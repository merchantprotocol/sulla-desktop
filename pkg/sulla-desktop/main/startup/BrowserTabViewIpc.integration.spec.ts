// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'vitest';

/** Executes actual main/renderer sources with only native and Vue scheduling ports stubbed. */
class BrowserAttachmentIntegration {
  readonly root = process.cwd();
  source(file: string): string { return readFileSync(path.join(this.root, 'pkg/sulla-desktop', file), 'utf8'); }
  evaluate(source: string, globals: Record<string, unknown>, result: string): any {
    const script = stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/^export /gm, ''), { mode: 'transform' });
    return vm.runInNewContext(`${script}\n;${result}`, globals);
  }

  async verify(): Promise<void> {
    const owner = { id: 1, isDestroyed: () => false };
    const wrongOwner = { id: 2, isDestroyed: () => false };
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    const navigations: string[] = [];
    const focus: unknown[] = [];
    const manager = {
      createView: () => undefined,
      ownsTab: (_id: string, window: unknown) => window === owner,
      getOwnerWindow: () => owner,
      setBounds: () => true,
      setFocusedTab: (id: unknown) => focus.push(id),
      wakeView: () => undefined,
      overlays: { add: () => () => undefined },
      getWebContents: () => ({ loadURL: (url: string) => { navigations.push(url); return Promise.resolve(); } }),
    };
    const { EventEmitter } = await import('node:events');
    const TabAccessPolicy = this.evaluate(this.source('main/browserTabs/TabAccessPolicy.ts'), {}, 'TabAccessPolicy');
    const registry = this.evaluate(this.source('main/browserTabs/TabRegistry.ts'), {
      EventEmitter, TabAccessPolicy, BrowserTabViewManager: { getInstance: () => manager }, setTimeout: () => 0,
    }, 'tabRegistry');
    const graphOwner = { kind: 'graph', sessionId: 'graph-one' };
    const record = registry.open({ assetId: 'graph-tab', url: 'https://graph.example/current', owner: graphOwner });
    const original = JSON.stringify(record);
    const Ipc = this.evaluate(this.source('main/startup/BrowserTabViewIpc.ts').replace(/await import\(/g, 'await ports('), {
      eventLoopLagMonitor:   { start: () => undefined },
      agentWindowFromSender: (sender: unknown) => sender,
      ports: async(id: string) => id.includes('TabRegistry') ? { tabRegistry: registry } : { BrowserTabViewManager: { getInstance: () => manager } },
    }, 'BrowserTabViewIpc');
    await new Ipc().register({ ipc: { handle: (name: string, handler: any) => handlers.set(name, handler) } });
    const invoke = (name: string, ...args: unknown[]) => handlers.get(name)?.({ sender: owner }, ...args) ?? Promise.resolve();
    const renderer = this.source('pages/BrowserTab.vue');
    const ensure = renderer.slice(renderer.indexOf('function ensureView('), renderer.indexOf('\nfunction navigate()'));
    const visibility = renderer.slice(renderer.indexOf('const shouldShowView = computed('), renderer.indexOf('// ── Lifecycle', renderer.indexOf('const shouldShowView = computed(')));
    const state = {
      props: { tabId: 'graph-tab', isVisible: true }, viewCreated: { value: false },
      showOverlay: { value: false }, loggedIn: { value: true }, tabMode: { value: 'browser' },
      viewContainerRef: { value: null }, loading: { value: true }, browserActionError: { value: '' },
      vaultPopupOpen: { value: false }, window: { innerHeight: 800, addEventListener() {}, removeEventListener() {} },
      ipcRenderer: { invoke }, nextTick: (callback: () => void) => callback(),
      sendBounds() {}, onKeydown() {}, lastSentBounds: '', resizeObserver: null,
      computed: (callback: () => boolean) => ({ get value() { return callback(); } }),
      watch: (_value: unknown, callback: (visible: boolean) => void) => { watcher = callback; },
    };
    let watcher: (visible: boolean) => void = () => undefined;
    const ui = this.evaluate(`${ensure}\n${visibility}`, state, '({ ensureView, shouldShowView })');
    ui.ensureView('https://stale-renderer.example/');
    // Drain the actual IPC/renderer promise chain, including the failure catch.
    for (let i = 0; i < 8; i++) await Promise.resolve();
    // risk: graph attachment failure silently disables all subsequent renderer visibility.
    assert.equal(state.viewCreated.value, true);
    assert.equal(state.browserActionError.value, '');
    assert.equal(ui.shouldShowView.value, true);
    watcher(ui.shouldShowView.value);
    await Promise.resolve();
    assert.deepEqual(focus, ['graph-tab']);
    assert.equal(JSON.stringify(record), original);
    assert.deepEqual(navigations, []);
    await invoke('browser-tab-view:create', 'graph-tab', 'https://another-stale.example/', {});
    assert.equal(JSON.stringify(record), original);
    // risk: window custody cannot authorize another shell's attachment or URL takeover.
    await assert.rejects(handlers.get('browser-tab-view:create')!({ sender: wrongOwner }, 'graph-tab', 'https://attack.example/', {}), /not owned/);
    assert.equal(JSON.stringify(record), original);
    // risk: successful attachment must not bypass login, overlay, hidden-tab or mode gates.
    state.loggedIn.value = false;
    assert.equal(ui.shouldShowView.value, false);
    state.loggedIn.value = true; state.showOverlay.value = true;
    assert.equal(ui.shouldShowView.value, false);
    state.showOverlay.value = false; state.props.isVisible = false;
    assert.equal(ui.shouldShowView.value, false);
    state.props.isVisible = true; state.tabMode.value = 'chat';
    assert.equal(ui.shouldShowView.value, false);
    state.tabMode.value = 'browser';
    await assert.rejects(handlers.get('browser-tab-view:create')!({ sender: null }, 'graph-tab', '', {}), /Untrusted/);
    await invoke('browser-tab-view:create', 'fresh-user', 'https://user.example/', {});
    assert.equal(registry.get('fresh-user').url, 'https://user.example/');
    assert.equal(registry.get('fresh-user').origin, 'user');
    assert.throws(() => registry.open({ assetId: 'graph-tab', url: 'https://attack.example/' }), /Browser tab is not available to this caller\./);
  }

  async verifyColdCreationRace(): Promise<void> {
    const owner = { id: 10, isDestroyed: () => false };
    const owners = new Map<string, unknown>();
    const focused: string[] = [];
    const created: Array<{ tabId: string; url: string; bounds: unknown }> = [];
    const bounds: Array<{ tabId: string; bounds: unknown }> = [];
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    const manager = {
      createView: (tabId: string, url: string, rect: unknown, window: unknown) => {
        owners.set(tabId, window ?? owner);
        created.push({ tabId, url, bounds: rect });
      },
      ownsTab: (tabId: string, window: unknown) => owners.get(tabId) === window,
      getOwnerWindow: (tabId: string) => owners.get(tabId) ?? null,
      setBounds: (tabId: string, rect: unknown) => { bounds.push({ tabId, bounds: rect }); return true; },
      setFocusedTab: (tabId: string | null) => { if (tabId) focused.push(tabId); },
      navigateTo: (tabId: string, url: string) => {
        if (!owners.has(tabId)) throw new Error(`Browser tab "${ tabId }" is not owned by this window`);
        created.push({ tabId, url, bounds: 'navigate' });
      },
      wakeView: () => undefined,
      overlays: { add: () => () => undefined },
      getWebContents: () => ({ loadURL: () => Promise.resolve() }),
    };
    const { EventEmitter } = await import('node:events');
    const TabAccessPolicy = this.evaluate(this.source('main/browserTabs/TabAccessPolicy.ts'), {}, 'TabAccessPolicy');
    const registry = this.evaluate(this.source('main/browserTabs/TabRegistry.ts'), {
      EventEmitter, TabAccessPolicy, BrowserTabViewManager: { getInstance: () => manager }, setTimeout: () => 0,
    }, 'tabRegistry');
    const Ipc = this.evaluate(this.source('main/startup/BrowserTabViewIpc.ts').replace(/await import\(/g, 'await ports('), {
      eventLoopLagMonitor: { start: () => undefined },
      agentWindowFromSender: (sender: unknown) => sender,
      ports: async(id: string) => id.includes('TabRegistry') ? { tabRegistry: registry } : { BrowserTabViewManager: { getInstance: () => manager } },
    }, 'BrowserTabViewIpc');
    await new Ipc().register({ ipc: { handle: (name: string, handler: any) => handlers.set(name, handler) } });

    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    const invoke = async(name: string, ...args: unknown[]) => {
      if (name === 'browser-tab-view:create') await createGate;
      return handlers.get(name)?.({ sender: owner }, ...args);
    };
    const scheduledTicks: Array<() => void> = [];
    const scheduledFrames: Array<() => void> = [];
    const observers: Array<{ callback: () => void }> = [];
    const rect = { x: 12, y: 30, width: 0, height: 0 };
    const state: Record<string, any> = {
      props: { tabId: 'cold-tab', isVisible: true }, viewCreated: { value: false },
      showOverlay: { value: false }, loggedIn: { value: true }, tabMode: { value: 'browser' },
      viewContainerRef: { value: { getBoundingClientRect: () => rect } },
      loading: { value: true }, browserActionError: { value: '' }, vaultPopupOpen: { value: false },
      sidePanelOpen: { value: false }, addressBarUrl: { value: 'https://first.example/' },
      addressInput: { value: { blur() {} } }, MODE_TITLES: { browser: 'Browser' },
      window: { innerHeight: 800, addEventListener() {}, removeEventListener() {} }, ipcRenderer: { invoke },
      updateTab: (_tabId: string, patch: { mode?: string }) => { if (patch.mode) state.tabMode.value = patch.mode; },
      nextTick: (callback: () => void) => scheduledTicks.push(callback), sendBounds() {}, onKeydown() {},
      lastSentBounds: '', resizeObserver: null,
      computed: (callback: () => boolean) => ({ get value() { return callback(); } }),
      watch: (_value: unknown, callback: (visible: boolean) => void) => { state.watcher = callback; },
      watcher: (_visible: boolean) => undefined,
      requestAnimationFrame: (callback: () => void) => { scheduledFrames.push(callback); return scheduledFrames.length; },
      cancelAnimationFrame: () => undefined,
      isBrowserTabTransferPending: () => false,
      ResizeObserver: class { constructor(callback: () => void) { observers.push({ callback }); } observe() {} disconnect() {} },
    };
    const renderer = this.source('pages/BrowserTab.vue');
    const boundsCode = renderer.slice(renderer.indexOf('function sendBounds()'), renderer.indexOf('/**\n * Create the WebContentsView'));
    const navigationCode = renderer.slice(renderer.indexOf('function normalizeUrl('), renderer.indexOf('// ── Preview tab'));
    const visibility = renderer.slice(renderer.indexOf('const shouldShowView = computed('), renderer.indexOf('// ── Lifecycle', renderer.indexOf('const shouldShowView = computed(')));
    const ui = this.evaluate(`${boundsCode}\n${navigationCode}\n${visibility}`, state, '({ navigate, shouldShowView, sendBounds })');

    ui.navigate();
    // Vue flushes the shouldShowView watcher before the nextTick DOM-creation callback.
    if (ui.shouldShowView.value) state.watcher(ui.shouldShowView.value);
    await Promise.resolve();
    assert.equal(focused.includes('cold-tab'), false, 'an unowned tab cannot be focused');
    scheduledTicks.shift()?.();
    await Promise.resolve();

    // The first layout is zero-width; resizing while create is delayed sends bounds
    // before the main process has registered this tab, so that update is dropped.
    rect.width = 640;
    rect.height = 500;
    observers[0]?.callback();
    scheduledFrames.shift()?.();
    state.addressBarUrl.value = 'https://latest.example/';
    ui.navigate();
    releaseCreate();
    for (let i = 0; i < 12; i++) await Promise.resolve();

    // risk: first navigation must recover focus and usable geometry after delayed creation.
    assert.deepEqual(focused, ['cold-tab']);
    assert.deepEqual(created.find(entry => entry.tabId === 'cold-tab' && entry.bounds !== 'navigate')?.bounds,
      { x: 12, y: 30, width: 0, height: 748 });
    assert.deepEqual(bounds.at(-1), { tabId: 'cold-tab', bounds: { x: 12, y: 30, width: 640, height: 748 } });
    // risk: rapid Enter submissions during first creation must not leave the older URL loaded.
    assert.deepEqual(created.filter(entry => entry.bounds === 'navigate').map(entry => entry.url), ['https://latest.example/']);
  }
}

describe('create IPC to renderer visibility integration', () => {
  it('attaches a graph-owned record only in its owner window without navigation or visibility bypass', async() => {
    await new BrowserAttachmentIntegration().verify();
  });

  it('waits for delayed cold-tab creation before focus, then reapplies resized bounds and the latest URL', async() => {
    await new BrowserAttachmentIntegration().verifyColdCreationRace();
  });
});
