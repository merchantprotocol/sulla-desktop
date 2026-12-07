// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { describe, it } from 'vitest';
import { BrowserTabViewCreation } from '../../pages/BrowserTabViewCreation';

/** Executes actual main/renderer sources with only native and Vue scheduling ports stubbed. */
class BrowserAttachmentIntegration {
  readonly root = process.cwd();
  source(file: string): string { return readFileSync(path.join(this.root, 'pkg/sulla-desktop', file), 'utf8'); }
  evaluate(source: string, globals: Record<string, unknown>, result: string): any {
    const script = stripTypeScriptTypes(source.replace(/^import[\s\S]*?;\n/gm, '').replace(/^export /gm, ''), { mode: 'transform' });
    return vm.runInNewContext(`${script}\n;${result}`, globals);
  }
  private snapshot<T>(value: T): T { return JSON.parse(JSON.stringify(value) ?? 'null') as T; }

  async verify(): Promise<void> {
    const owner = { id: 1, isDestroyed: () => false };
    const wrongOwner = { id: 2, isDestroyed: () => false };
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    const navigations: string[] = [];
    const focus: unknown[] = [];
    const manager = {
      createView: () => undefined,
      destroyView: () => undefined,
      ownsTab: (_id: string, window: unknown) => window === owner,
      getOwnerWindow: () => owner,
      setBounds: () => true,
      setFocusedTab: (id: unknown) => focus.push(id),
      isTransferring: () => false,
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
    const ui = this.evaluate(visibility, state, '({ shouldShowView })');
    const creation = new BrowserTabViewCreation({
      tabId: 'graph-tab',
      generation: 'graph-generation',
      invoke: (name, ...args) => invoke(name, ...args),
      nextTick: () => Promise.resolve(),
      getBounds: () => ({ x: 10, y: 20, width: 640, height: 500 }),
      onContainerReady: () => undefined,
      onCreated: () => { state.viewCreated.value = true; },
      onError: (_stage, error) => { state.browserActionError.value = String(error); },
    });
    await creation.ensure('https://stale-renderer.example/');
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

    // Agent identity is established by the main-process registry before the renderer mounts;
    // selecting the attached tab must not downgrade that trusted provenance.
    const mainCreatedAgent = registry.open({
      assetId: 'main-created-agent-url', url: 'https://agent-url.example/', origin: 'agent', ownerWindow: owner,
    });
    await invoke('browser-tab-view:create', mainCreatedAgent.assetId, mainCreatedAgent.url, {}, 'agent-url-generation');
    await invoke('browser-tab-view:focus', mainCreatedAgent.assetId);
    assert.equal(registry.get(mainCreatedAgent.assetId).origin, 'agent');

    let releaseAReply!: () => void;
    const aReplyGate = new Promise<void>(resolve => { releaseAReply = resolve; });
    let signalAInserted!: () => void;
    const aInserted = new Promise<void>(resolve => { signalAInserted = resolve; });
    let staleDestroy: Promise<unknown> | undefined;
    let oldRendererVisible = false;
    const oldAttachment = new BrowserTabViewCreation({
      tabId: 'fresh-user',
      generation: 'old-renderer-generation',
      invoke: async(channel, ...args) => {
        const pending = invoke(channel, ...args);
        if (channel === 'browser-tab-view:create') {
          await pending;
          signalAInserted();
          await aReplyGate;
          return;
        }
        if (channel === 'browser-tab-view:destroy') staleDestroy = pending;
        return pending;
      },
      nextTick: () => Promise.resolve(),
      getBounds: () => ({ x: 10, y: 20, width: 640, height: 500 }),
      onContainerReady: () => undefined,
      onCreated: () => { oldRendererVisible = true; },
      onError: () => undefined,
    });
    const oldCreation = oldAttachment.ensure('https://user.example/') as Promise<void>;
    await aInserted;
    const oldRecord = registry.get('fresh-user');
    assert.ok(oldRecord);
    assert.equal(registry.close('fresh-user'), true);
    oldAttachment.dispose();
    const replacementRecord = registry.open({
      assetId: 'fresh-user', url: 'https://replacement.example/', origin: 'user', ownerWindow: owner,
    });
    assert.notEqual(replacementRecord, oldRecord);

    let replacementDestroy: Promise<unknown> | undefined;
    const replacement = new BrowserTabViewCreation({
      tabId: 'fresh-user',
      generation: 'replacement-renderer-generation',
      invoke: (channel, ...args) => {
        const pending = invoke(channel, ...args);
        if (channel === 'browser-tab-view:destroy') replacementDestroy = pending;
        return pending;
      },
      nextTick: () => Promise.resolve(),
      getBounds: () => ({ x: 10, y: 20, width: 640, height: 500 }),
      onContainerReady: () => undefined,
      onCreated: () => undefined,
      onError: () => undefined,
    });
    await replacement.ensure('https://replacement.example/');
    await assert.rejects(
      handlers.get('browser-tab-view:destroy')!({ sender: wrongOwner }, 'fresh-user', 'replacement-renderer-generation'),
      /not owned/,
    );
    assert.equal(registry.get('fresh-user'), replacementRecord);
    releaseAReply();
    await oldCreation;
    assert.ok(staleDestroy);
    await staleDestroy;
    // risk: late A cleanup must not close same-owner B after tab restore reuses the ID.
    assert.equal(registry.get('fresh-user'), replacementRecord);
    assert.equal(oldRendererVisible, false);
    replacement.dispose();
    assert.ok(replacementDestroy);
    await replacementDestroy;
    assert.equal(registry.get('fresh-user'), null);
    assert.throws(() => registry.open({ assetId: 'graph-tab', url: 'https://attack.example/' }), /Browser tab is not available to this caller\./);
  }

  async verifyColdCreationRace(): Promise<void> {
    const owner = { id: 10, isDestroyed: () => false };
    const owners = new Map<string, unknown>();
    const focused: string[] = [];
    const created: Array<{ tabId: string; url: string; bounds: unknown }> = [];
    const bounds: Array<{ tabId: string; bounds: unknown }> = [];
    const navigated: string[] = [];
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    const manager = {
      createView: (tabId: string, url: string, rect: unknown, window: unknown) => {
        owners.set(tabId, window ?? owner);
        created.push({ tabId, url, bounds: this.snapshot(rect) });
      },
      ownsTab: (tabId: string, window: unknown) => owners.get(tabId) === window,
      getOwnerWindow: (tabId: string) => owners.get(tabId) ?? null,
      setBounds: (tabId: string, rect: unknown) => { bounds.push({ tabId, bounds: this.snapshot(rect) }); return true; },
      setFocusedTab: (tabId: string | null) => { if (tabId) focused.push(tabId); },
      navigateTo: (tabId: string, url: string) => {
        if (!owners.has(tabId)) throw new Error(`Browser tab "${ tabId }" is not owned by this window`);
        navigated.push(url);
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

    let releaseCreateDispatch!: () => void;
    const createDispatchGate = new Promise<void>(resolve => { releaseCreateDispatch = resolve; });
    let signalCreateDispatchStarted!: () => void;
    const createDispatchStarted = new Promise<void>(resolve => { signalCreateDispatchStarted = resolve; });
    let createRequestBounds: unknown;
    let releaseCreateReply!: () => void;
    const createReplyGate = new Promise<void>(resolve => { releaseCreateReply = resolve; });
    let signalCreateInserted!: () => void;
    const createInserted = new Promise<void>(resolve => { signalCreateInserted = resolve; });
    const invoke = async(name: string, ...args: unknown[]) => {
      if (name === 'browser-tab-view:create') {
        createRequestBounds = this.snapshot(args[2]);
        signalCreateDispatchStarted();
        await createDispatchGate;
      }
      const pending = handlers.get(name)?.({ sender: owner }, ...args);
      if (name === 'browser-tab-view:create') {
        await pending;
        signalCreateInserted();
        await createReplyGate;
        return;
      }
      return pending;
    };
    const scheduledTicks: Array<() => void> = [];
    const scheduledFrames: Array<() => void> = [];
    const observers: Array<{ callback: () => void }> = [];
    const rect = { x: 12, y: 30, width: 0, height: 0 };
    let ui: any;
    let viewCreatedValue = false;
    let watcher: (visible: boolean) => void = () => undefined;
    const viewCreated = {} as { value: boolean };
    Object.defineProperty(viewCreated, 'value', {
      get: () => viewCreatedValue,
      set: (visible: boolean) => {
        viewCreatedValue = visible;
        if (visible && ui?.shouldShowView.value) watcher(ui.shouldShowView.value);
      },
    });
    const state: Record<string, any> = {
      props: { tabId: 'cold-tab', isVisible: true }, viewCreated,
      showOverlay: { value: false }, loggedIn: { value: true }, tabMode: { value: 'welcome' },
      viewContainerRef: { value: { getBoundingClientRect: () => rect } },
      loading: { value: false }, browserActionError: { value: '' }, vaultPopupOpen: { value: false },
      sidePanelOpen: { value: false }, addressBarUrl: { value: 'https://first.example/' },
      pageUrlWhileEditing: '',
      addressInput: { value: { blur() {} } }, MODE_TITLES: { browser: 'Browser' },
      window: { innerHeight: 800, addEventListener() {}, removeEventListener() {} }, ipcRenderer: { invoke },
      updateTab: (_tabId: string, patch: { mode?: string }) => { if (patch.mode) state.tabMode.value = patch.mode; },
      nextTick: (callback?: () => void) => {
        if (callback) { callback(); return Promise.resolve(); }
        return new Promise<void>(resolve => scheduledTicks.push(resolve));
      },
      sendBounds() {}, onKeydown() {},
      lastSentBounds: '', resizeObserver: null,
      computed: (callback: () => boolean) => ({ get value() { return callback(); } }),
      watch: (value: { value: boolean }, callback: (visible: boolean) => void, options?: { immediate?: boolean }) => {
        watcher = callback;
        if (options?.immediate) callback(value.value);
      },
      requestAnimationFrame: (callback: () => void) => { scheduledFrames.push(callback); return scheduledFrames.length; },
      cancelAnimationFrame: () => undefined,
      isBrowserTabTransferPending: () => false,
      ResizeObserver: class { constructor(callback: () => void) { observers.push({ callback }); } observe() {} disconnect() {} },
      BrowserTabViewCreation,
      crypto: { randomUUID: () => 'cold-renderer-generation' },
    };
    const renderer = this.source('pages/BrowserTab.vue');
    const addressFormStart = renderer.lastIndexOf('<form', renderer.indexOf('ref="addressInput"'));
    const addressFormEnd = renderer.indexOf('</form>', addressFormStart);
    assert.notEqual(addressFormStart, -1);
    assert.notEqual(addressFormEnd, -1);
    const addressSubmitHandler = renderer.slice(addressFormStart, addressFormEnd).match(/@submit\.prevent="([^"]+)"/)?.[1];
    assert.equal(addressSubmitHandler, 'promote(); navigate()');
    const normalizeUrlCode = renderer.slice(renderer.indexOf('function normalizeUrl('), renderer.indexOf('// Bounds updates are coalesced'));
    const boundsCode = renderer.slice(renderer.indexOf('// Bounds updates are coalesced'), renderer.indexOf('const browserViewCreation'));
    const creationCode = renderer.slice(renderer.indexOf('const browserViewCreation'), renderer.indexOf('/**\n * Create the WebContentsView'));
    const navigationCode = renderer.slice(renderer.indexOf('function ensureView('), renderer.indexOf('// ── Preview tab'));
    const visibilityStart = renderer.indexOf('const shouldShowView = computed(');
    const visibilityWatcherStart = renderer.indexOf('watch(shouldShowView,', visibilityStart);
    const visibilityEnd = renderer.indexOf('// ── Lifecycle', visibilityWatcherStart);
    const visibility = renderer.slice(visibilityStart, visibilityWatcherStart);
    const visibilityWatcher = renderer.slice(visibilityWatcherStart, visibilityEnd);
    ui = this.evaluate(`${normalizeUrlCode}\n${boundsCode}\n${creationCode}\n${navigationCode}\n${visibility}\n${visibilityWatcher}`, state, '({ navigate, shouldShowView, sendBounds, getViewBounds, browserViewCreation })');
    const submitted: string[] = [];
    let pendingNavigation: Promise<void> | undefined;
    const submitAddressBar = this.evaluate(
      `function submitAddressBar() { ${ addressSubmitHandler }; }`,
      {
        promote:  () => submitted.push('promote'),
        navigate: () => { submitted.push('navigate'); pendingNavigation = ui.navigate(); },
      },
      'submitAddressBar',
    );

    // risk: Enter must follow the real form-submit wiring into cold-tab navigation.
    submitAddressBar();
    assert.deepEqual(submitted, ['promote', 'navigate']);
    const creation = pendingNavigation;
    assert.ok(creation);
    assert.equal(state.loading.value, true, 'address-bar Enter preserves the existing loading state');
    scheduledTicks.shift()?.();
    await createDispatchStarted;
    assert.deepEqual(createRequestBounds, { x: 12, y: 30, width: 0, height: 748 }, 'the actual create IPC captures the initial zero-width layout');
    assert.equal(focused.includes('cold-tab'), false, 'an unowned tab cannot be focused');
    assert.equal(created.some(entry => entry.tabId === 'cold-tab'), false, 'delayed creation has not reached main yet');

    // The first layout is zero-width; bounds sent before main owns the tab are dropped.
    rect.width = 640;
    rect.height = 500;
    observers[0]?.callback();
    while (scheduledFrames.length) scheduledFrames.shift()?.();
    assert.equal(bounds.length, 0, 'pre-creation resize cannot update a view main does not own yet');
    state.addressBarUrl.value = 'https://latest.example/';
    submitAddressBar();
    assert.deepEqual(submitted, ['promote', 'navigate', 'promote', 'navigate']);

    // Main inserts the zero-width view while the first renderer reply is still delayed.
    releaseCreateDispatch();
    await createInserted;
    assert.deepEqual(created.find(entry => entry.tabId === 'cold-tab')?.bounds,
      { x: 12, y: 30, width: 0, height: 748 });
    assert.equal(focused.includes('cold-tab'), false, 'the renderer still waits for create before focusing');

    // A second resize reaches the owned view during the delayed create reply.
    rect.width = 650;
    observers[0]?.callback();
    while (scheduledFrames.length) scheduledFrames.shift()?.();
    const boundsBeforeCreateReply = bounds.length;
    assert.deepEqual(bounds.at(-1), { tabId: 'cold-tab', bounds: { x: 12, y: 30, width: 650, height: 748 } });

    releaseCreateReply();
    await creation;
    assert.equal(bounds.length, boundsBeforeCreateReply + 1, 'creation completion reapplies the latest usable bounds');
    assert.deepEqual(bounds.at(-1), { tabId: 'cold-tab', bounds: { x: 12, y: 30, width: 650, height: 748 } });
    while (scheduledFrames.length) scheduledFrames.shift()?.();

    // risk: first navigation must recover focus and usable geometry after delayed creation.
    assert.deepEqual(focused, ['cold-tab']);
    assert.deepEqual(created.find(entry => entry.tabId === 'cold-tab')?.bounds,
      { x: 12, y: 30, width: 0, height: 748 });
    assert.deepEqual(bounds.at(-1), { tabId: 'cold-tab', bounds: { x: 12, y: 30, width: 650, height: 748 } });
    // risk: rapid Enter submissions during first creation must not leave the older URL loaded.
    assert.deepEqual(navigated, ['https://latest.example/']);

    rect.width = 700;
    observers[0]?.callback();
    while (scheduledFrames.length) scheduledFrames.shift()?.();
    assert.deepEqual(bounds.at(-1), { tabId: 'cold-tab', bounds: { x: 12, y: 30, width: 700, height: 748 } });
  }

  async verifyRetryAndClose(): Promise<void> {
    const errors: string[] = [];
    let attempts = 0;
    let created = 0;
    const retry = new BrowserTabViewCreation({
      tabId: 'retry-tab',
      generation: 'retry-renderer-generation',
      invoke: async channel => {
        if (channel === 'browser-tab-view:create' && attempts++ === 0) throw new Error('temporary create failure');
      },
      nextTick: () => Promise.resolve(),
      getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
      onContainerReady: () => undefined,
      onCreated: () => { created++; },
      onError: stage => { errors.push(stage); },
    });

    await retry.ensure('https://first.example/');
    // risk: a rejected first create must leave the address bar able to retry.
    assert.deepEqual(errors, ['create']);
    assert.equal(created, 0);
    await retry.ensure('https://retry.example/');
    assert.equal(created, 1);

    let releaseCreate!: () => void;
    const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
    let signalCreateStarted!: () => void;
    const createStarted = new Promise<void>(resolve => { signalCreateStarted = resolve; });
    const events: string[] = [];
    let mainOwnsView = false;
    const closing = new BrowserTabViewCreation({
      tabId: 'closing-tab',
      generation: 'closing-renderer-generation',
      invoke: async channel => {
        if (channel === 'browser-tab-view:create') {
          events.push('create-start');
          signalCreateStarted();
          await createGate;
          mainOwnsView = true;
          events.push('create-finished');
        } else if (channel === 'browser-tab-view:destroy') {
          events.push('destroy');
          if (mainOwnsView) mainOwnsView = false;
        }
      },
      nextTick: () => Promise.resolve(),
      getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
      onContainerReady: () => undefined,
      onCreated: () => { events.push('visible'); },
      onError: () => undefined,
    });
    const pendingClose = closing.ensure('https://closing.example/');
    await createStarted;
    closing.dispose();
    releaseCreate();
    await pendingClose;
    // risk: closing during delayed creation must remove its view after create, not orphan it.
    assert.deepEqual(events, ['create-start', 'create-finished', 'destroy']);
    assert.equal(mainOwnsView, false);
  }
}

describe('create IPC to renderer visibility integration', () => {
  it('attaches a graph-owned record only in its owner window without navigation or visibility bypass', async() => {
    await new BrowserAttachmentIntegration().verify();
  });

  it('waits for delayed cold-tab creation before focus, then reapplies resized bounds and the latest URL', async() => {
    await new BrowserAttachmentIntegration().verifyColdCreationRace();
  });

  it('allows retry after create failure and destroys a view closed during delayed creation', async() => {
    await new BrowserAttachmentIntegration().verifyRetryAndClose();
  });
});
