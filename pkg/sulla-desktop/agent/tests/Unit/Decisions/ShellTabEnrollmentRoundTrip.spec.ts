// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick, onMounted, reactive, ref, watch } from 'vue';

import { initSullaApprovalEvents } from '@pkg/main/sullaApprovalEvents';
import { InternalTabViewIpc } from '@pkg/main/startup/InternalTabViewIpc';
import { useBrowserTabs } from '@pkg/composables/useBrowserTabs';
import { applyInternalTabUpdate, watchRoutedInternalTabMode } from '@pkg/pages/AgentRouterInternalTabEnrollment';
import { InternalTabDecisionModeGate } from '@pkg/pages/InternalTabDecisionModeGate';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  oneWay: new Map<string, (...args: any[]) => any>(),
  windows: [] as any[],
  views: [] as any[],
  hostSender: null as any,
  rendererInvoke: vi.fn((channel: string) => Promise.resolve(channel === 'tabs:list' ? [] : undefined)),
  changed: vi.fn(),
  list: vi.fn(),
  resolve: vi.fn(),
}));

vi.mock('electron', () => {
  const BrowserWindow = {
    fromWebContents: (contents: any) => state.windows.find(window => window.webContents === contents) ?? null,
    getAllWindows: () => state.windows,
  };
  class WebContentsView {
    webContents: any = {
      mainFrame: { url: '' },
      loadURL: vi.fn(async(url: string) => { this.webContents.mainFrame.url = url; }),
      on: vi.fn(),
      isDestroyed: vi.fn(() => false),
      close: vi.fn(),
      send: vi.fn(),
    };
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
    constructor() { state.views.push(this); }
  }
  const ipcMain = { on: (name: string, listener: (...args: any[]) => any) => state.oneWay.set(name, listener) };
  const ipcRenderer = {
    send: vi.fn(), sendSync: vi.fn(() => null), invoke: state.rendererInvoke,
    on: vi.fn(), once: vi.fn(), removeListener: vi.fn(), removeAllListeners: vi.fn(),
  };
  const electron = { app: { isPackaged: true }, BrowserWindow, WebContentsView, ipcMain, ipcRenderer };
  return { ...electron, default: electron };
});

vi.mock('@pkg/window', () => ({ windowMapping: { 'main-agent': 1 } }));
vi.mock('@pkg/main/startup/AppStartupTelemetry', () => ({ AppStartupTelemetry: { startupId: 'test-startup' } }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: {} }));
vi.mock('@pkg/main/startup/OwnerChatNavigationService', () => ({ OwnerChatNavigationService: class { register() {} } }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: (name: string, handler: (...args: any[]) => any) => state.handlers.set(name, handler) }) }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: {
  subscribe: vi.fn((listener: (...args: any[]) => any) => { state.changed.mockImplementation(listener); return () => undefined }), list: state.list, resolve: state.resolve,
  listForConversation: state.list, listTranscriptDecisions: state.list, listTranscriptHistory: state.list,
  dismiss: vi.fn(), policies: vi.fn(async() => []), find: vi.fn(), setPolicy: vi.fn(),
} }));
vi.mock('@pkg/agent/services/ApprovalService', () => ({ ApprovalService: { getInstance: () => ({ resolve: vi.fn(), resolveQuestion: vi.fn() }) } }));
vi.mock('@pkg/agent/services/DecisionExpirySweeper', () => ({ DecisionExpirySweeper: class { start() {} } }));
vi.mock('@pkg/agent/tools/toolRuntime', () => ({ toolRuntime: { start: vi.fn() } }));
vi.mock('@pkg/agent/tools', () => ({ toolRegistry: { getCategories: () => [], getToolNamesForCategory: () => [], getToolDescription: () => '' } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { error: vi.fn(), warn: vi.fn() } } }));
vi.mock('@pkg/main/sullaFilesClient', () => ({ getSullaFilesClient: () => ({ json: vi.fn() }) }));
vi.mock('@pkg/main/sullaFilesWatcher', () => ({ getSullaFilesWatcher: () => ({ requestNativeFiles: vi.fn() }) }));
vi.mock('@pkg/main/FilesPublishBatch', () => ({ FilesPublishBatch: class { authorize() {} request() {} apply() {} } }));
vi.mock('@pkg/main/TeamsAgentDraftWriter', () => ({ TeamsAgentDraftWriter: class {} }));
vi.mock('@pkg/main/TeamsDraftWriteFlow', () => ({ TeamsDraftWriteFlow: class { write() {} } }));
vi.mock('@pkg/main/FilesPublishDecisionApplier', () => ({ FilesPublishDecisionApplier: class { start() {} } }));

const appUrl = 'app://./agent.html#/Browser/decision-tab';
const bounds = { x: 0, y: 0, width: 100, height: 80 };

function shellWindow() {
  const mainFrame = { url: appUrl };
  const window = {
    id: 1,
    isDestroyed: () => false,
    once: vi.fn(),
    webContents: { mainFrame, send: vi.fn() },
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  };
  state.windows.push(window);
  return window;
}

function ipcEvent(sender: any) { return { sender, senderFrame: sender.mainFrame } as any }

function mountModeProbe(store: ReturnType<typeof useBrowserTabs>, tabId: string, gate: InternalTabDecisionModeGate, events: string[] = []) {
  const mounted: string[] = [];
  const renderedMode = ref(store.getTab(tabId)!.mode);
  const component = (mode: string) => defineComponent({
    name: `${ mode }SurfaceProbe`,
    setup() {
      onMounted(() => { mounted.push(mode); events.push(`mount:${ mode }`); });
      return () => h('div', mode);
    },
  });
  const components = {
    secretary: component('secretary'), preferences: component('preferences'), paper: component('paper'), chat: component('chat'), decide: component('decide'),
  };
  const root = document.body.appendChild(document.createElement('div'));
  const app = createApp({ setup: () => () => h(components[renderedMode.value as keyof typeof components], { key: renderedMode.value }) });
  app.mount(root);
  const stop = watch(() => store.getTab(tabId)?.mode, async(mode) => {
    if (!mode) return;
    const decision = await gate.beforeMount(mode);
    if (decision === 'mount') renderedMode.value = mode;
    else if (decision === 'block') store.updateTab(tabId, { mode: renderedMode.value, title: renderedMode.value });
  }, { flush: 'sync' });
  return { app, root, stop, mounted, renderedMode };
}

describe('shell-driven internal tab decision enrollment', () => {
  beforeEach(async() => {
    state.handlers.clear();
    state.oneWay.clear();
    state.windows.length = 0;
    state.views.length = 0;
    state.hostSender = null;
    state.rendererInvoke.mockReset().mockImplementation((channel: string, ...args: any[]) => {
      if (channel === 'internal-tab-view:revoke-decision-authority') {
        const handler = state.handlers.get(channel);
        if (!handler || !state.hostSender) return Promise.reject(new Error('No host revocation acknowledgement'));
        return Promise.resolve(handler(ipcEvent(state.hostSender), ...args));
      }
      return Promise.resolve(channel === 'tabs:list' ? [] : undefined);
    });
    state.list.mockReset().mockResolvedValue([]);
    state.changed.mockReset();
    state.resolve.mockReset().mockResolvedValue({ settled: true });
    (InternalTabViewManager.getInstance() as any).tabs.clear();
    initSullaApprovalEvents();
    const ipc = { handle: (name: string, handler: (...args: any[]) => any) => state.handlers.set(name, handler) };
    await new InternalTabViewIpc().register({ ipc } as any);
  });

  it.each(['chat', 'decide'] as const)('routes Welcome → %s through the real shell update/activate event round trip', async mode => {
    // risk: the shell watcher must observe the hosted tab's production ID/mode update and replace the old renderer.
    const owner = shellWindow();
    const id = 'decision-tab';
    const shellEvent = ipcEvent(owner.webContents);
    const activate = state.handlers.get('internal-tab-view:activate')!;
    activate(shellEvent, id, 'main', bounds, { id, mode: 'welcome', title: 'Welcome' });
    const manager = InternalTabViewManager.getInstance() as any;
    const oldSender = manager.tabs.get(id).view.webContents;
    const forged = { id, mode, title: 'New Chat', agentChat: { threadId: 'renderer-supplied' }, content: '<script>bad()</script>', url: 'https://evil.test' };
    const tabs = reactive([{ id, mode: 'welcome', title: 'Welcome' }]);
    const routePath = ref(`/Browser/${ id }`);
    const invokeActivate = vi.fn((tabId: string) => {
      activate(shellEvent, tabId, 'main', bounds, tabs.find(tab => tab.id === tabId));
    });
    const stop = watchRoutedInternalTabMode({ processPerTab: true, routePath: () => routePath.value, tabs: () => tabs, activate: invokeActivate });
    const updateEvent = state.oneWay.get('internal-tab-view:update')!;

    updateEvent({ sender: oldSender }, id, forged);
    expect(manager.isDecisionSurface(oldSender)).toBe(false);
    const updated = owner.webContents.send.mock.calls.find((call: any[]) => call[0] === 'internal-tab-view:updated')!;
    expect(updated).toEqual(['internal-tab-view:updated', id, forged]);
    applyInternalTabUpdate(updated[1], updated[2], (tabId, descriptor: any) => {
      const index = tabs.findIndex(tab => tab.id === tabId);
      tabs[index] = { ...tabs[index], ...descriptor };
    });

    await nextTick();
    await nextTick();
    await Promise.resolve();
    expect(invokeActivate).toHaveBeenCalledExactlyOnceWith(id);
    expect(oldSender.close).toHaveBeenCalledOnce();
    const replacement = manager.tabs.get(id).view.webContents;
    expect(replacement).not.toBe(oldSender);
    await expect(state.handlers.get('decisions:list')!(ipcEvent(oldSender))).rejects.toThrow('Only the Desktop application can decide.');
    await expect(state.handlers.get('decisions:list')!(ipcEvent(replacement))).resolves.toEqual([]);

    const descriptorEvent: any = { sender: replacement, returnValue: undefined };
    state.oneWay.get('internal-tab-view:descriptor')!(descriptorEvent, id);
    expect(descriptorEvent.returnValue).toEqual({ id, mode, title: 'New Chat' });
    stop();
  });

  it.each(['preferences', 'paper'] as const)('revokes Secretary authority before the %s surface can mount', async mode => {
    // risk: mode changes from the real tab store must wait for main before rendering Preferences or Paper.
    const store = useBrowserTabs();
    const tab = store.createTab('about:blank', { mode: 'secretary' });
    const owner = shellWindow();
    const shellEvent = ipcEvent(owner.webContents);
    const activate = state.handlers.get('internal-tab-view:activate')!;
    activate(shellEvent, tab.id, 'main', bounds, { id: tab.id, mode: 'secretary', title: 'Secretary' });
    const manager = InternalTabViewManager.getInstance() as any;
    const sender = manager.tabs.get(tab.id).view.webContents;
    state.hostSender = sender;
    const gate = new InternalTabDecisionModeGate(tab.id, id => ipcRenderer.invoke('internal-tab-view:revoke-decision-authority', id), true);
    const order: string[] = [];
    const probe = mountModeProbe(store, tab.id, gate, order);
    await nextTick();
    probe.mounted.splice(0);
    order.splice(0);
    const optionAndFeedback = {
      id: 'question-with-option',
      conversationId: 'thread-with-option',
      action: 'answered',
      answers: [{ question: 'Which path?', selected: ['Keep the changes'] }],
      note: 'I chose this option because it matches the requested outcome.',
    };
    await expect(state.handlers.get('decisions:resolve')!(ipcEvent(sender), optionAndFeedback)).resolves.toEqual({ settled: true });
    expect(state.resolve).toHaveBeenCalledWith(optionAndFeedback, { kind: 'human' });
    state.resolve.mockClear();

    let invocationError: unknown;
    state.rendererInvoke.mockImplementation(async(channel: string, id: string) => {
      try {
        expect(channel).toBe('internal-tab-view:revoke-decision-authority');
        const ack = state.handlers.get(channel)!(ipcEvent(sender), id);
        order.push('main-revoked');
        expect(ack).toBe(true);
        expect(manager.isDecisionSurface(sender)).toBe(false);
        await expect(state.handlers.get('decisions:list')!(ipcEvent(sender))).rejects.toThrow('Only the Desktop application can decide.');
        await expect(state.handlers.get('decisions:resolve')!(ipcEvent(sender), { id: 'decision-1', action: 'approved' })).rejects.toThrow('Only the Desktop application can decide.');
      expect(state.resolve).not.toHaveBeenCalled();
        state.changed({ id: 'decision-1', action: 'approved' });
        expect(sender.send).not.toHaveBeenCalledWith('decisions:changed', expect.anything());
        expect(probe.mounted).not.toContain(mode);
        return ack;
      } catch (error) {
        invocationError = error;
        throw error;
      }
    });

    store.updateTab(tab.id, { mode, title: mode });
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();

    expect(state.rendererInvoke).toHaveBeenCalledWith('internal-tab-view:revoke-decision-authority', tab.id);
    expect(invocationError).toBeUndefined();
    expect(order).toContain('main-revoked');
    expect(probe.renderedMode.value).toBe(mode);
    expect(probe.mounted).toEqual([mode]);
    expect(order).toEqual(['main-revoked', `mount:${ mode }`]);
    probe.stop();
    probe.app.unmount();
    probe.root.remove();
    store.releaseTab(tab.id);
  });

  it.each(['chat', 'decide'] as const)('keeps the %s host on its decision surface while a non-decision transition has a deferred negative acknowledgement', async mode => {
    // risk: a delayed or negative main acknowledgement must leave the existing decision host mounted and usable
    const store = useBrowserTabs();
    const tab = store.createTab('about:blank', { mode });
    const owner = shellWindow();
    const shellEvent = ipcEvent(owner.webContents);
    const activate = state.handlers.get('internal-tab-view:activate')!;
    activate(shellEvent, tab.id, 'main', bounds, { id: tab.id, mode, title: mode });
    const manager = InternalTabViewManager.getInstance() as any;
    const sender = manager.tabs.get(tab.id).view.webContents;
    const pendingAcks: ((acknowledged: boolean) => void)[] = [];
    const gate = new InternalTabDecisionModeGate(tab.id, () => new Promise(resolve => pendingAcks.push(resolve)), true);
    const probe = mountModeProbe(store, tab.id, gate);
    await nextTick();
    probe.mounted.splice(0);

    store.updateTab(tab.id, { mode: 'preferences', title: 'Preferences' });
    await vi.waitFor(() => expect(pendingAcks).toHaveLength(1));
    expect(probe.renderedMode.value).toBe(mode);
    expect(probe.mounted).not.toContain('preferences');
    expect(manager.isDecisionSurface(sender)).toBe(true);

    pendingAcks[0]!(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();
    expect(probe.renderedMode.value).toBe(mode);
    expect(probe.mounted).not.toContain('preferences');
    expect(manager.isDecisionSurface(sender)).toBe(true);

    probe.stop();
    probe.app.unmount();
    probe.root.remove();
    store.releaseTab(tab.id);
  });

  it('fails closed on a missing acknowledgement and returns to decision UI only through a replacement host', async() => {
    // risk: failure or timeout never mounts a non-decision surface; a revoked host cannot render decisions again.
    const store = useBrowserTabs();
    const tab = store.createTab('about:blank', { mode: 'secretary' });
    const owner = shellWindow();
    const shellEvent = ipcEvent(owner.webContents);
    const activate = state.handlers.get('internal-tab-view:activate')!;
    activate(shellEvent, tab.id, 'main', bounds, { id: tab.id, mode: 'secretary', title: 'Secretary' });
    const manager = InternalTabViewManager.getInstance() as any;
    const sender = manager.tabs.get(tab.id).view.webContents;
    state.hostSender = sender;
    const failFirstRevocation = vi.fn()
      .mockRejectedValueOnce(new Error('ack failed'))
      .mockImplementation(() => new Promise(() => {}));
    const failedGate = new InternalTabDecisionModeGate(tab.id, failFirstRevocation, true, 50);
    const failedProbe = mountModeProbe(store, tab.id, failedGate);
    await nextTick();
    store.updateTab(tab.id, { mode: 'preferences', title: 'Preferences' });
    store.updateTab(tab.id, { mode: 'paper', title: 'Paper' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const failedTransition = {
      mode: store.getTab(tab.id)?.mode,
      mounted: [...failedProbe.mounted],
      renderMode: failedProbe.renderedMode.value,
      revokeCalls: failFirstRevocation.mock.calls.length,
    };
    failedProbe.stop();
    failedProbe.app.unmount();
    failedProbe.root.remove();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(failedTransition).toEqual({ mode: 'secretary', mounted: ['secretary'], renderMode: 'secretary', revokeCalls: 1 });
    await expect(new InternalTabDecisionModeGate(tab.id, () => new Promise(() => {}), true, 5).beforeMount('paper')).resolves.toBe('block');

    const gate = new InternalTabDecisionModeGate(tab.id, id => ipcRenderer.invoke('internal-tab-view:revoke-decision-authority', id), true);
    const order: string[] = [];
    const probe = mountModeProbe(store, tab.id, gate, order);
    await nextTick();
    const shellTabs = reactive([{ id: tab.id, mode: 'secretary', title: 'Secretary' }]);
    const stopRouted = watchRoutedInternalTabMode({
      processPerTab: true,
      routePath: () => `/Browser/${ tab.id }`,
      tabs: () => shellTabs,
      activate: id => activate(shellEvent, id, 'main', bounds, shellTabs[0]),
    });
    const applyShellUpdate = (descriptor: unknown) => {
      const updates = owner.webContents.send.mock.calls.filter((call: any[]) => call[0] === 'internal-tab-view:updated');
      const latest = updates[updates.length - 1]!;
      applyInternalTabUpdate(latest[1], descriptor, (_id, value: any) => { shellTabs[0] = { ...shellTabs[0], ...value }; });
    };
    const update = state.oneWay.get('internal-tab-view:update')!;
    state.rendererInvoke.mockImplementation(async(channel: string, id: string) => state.handlers.get(channel)!(ipcEvent(sender), id));

    store.updateTab(tab.id, { mode: 'preferences', title: 'Preferences' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();
    expect(gate.isRevoked).toBe(true);
    update({ sender }, tab.id, { id: tab.id, mode: 'preferences', title: 'Preferences' });
    applyShellUpdate({ id: tab.id, mode: 'preferences', title: 'Preferences' });

    store.updateTab(tab.id, { mode: 'chat', title: 'Chat' });
    await nextTick();
    expect(probe.renderedMode.value).toBe('preferences');
    update({ sender }, tab.id, { id: tab.id, mode: 'chat', title: 'Chat' });
    applyShellUpdate({ id: tab.id, mode: 'chat', title: 'Chat' });
    await nextTick();
    await nextTick();

    const replacement = manager.tabs.get(tab.id).view.webContents;
    expect(replacement).not.toBe(sender);
    expect(sender.close).toHaveBeenCalledOnce();
    await expect(state.handlers.get('decisions:list')!(ipcEvent(sender))).rejects.toThrow('Only the Desktop application can decide.');
    await expect(state.handlers.get('decisions:list')!(ipcEvent(replacement))).resolves.toEqual([]);
    stopRouted();
    probe.stop();
    probe.app.unmount();
    probe.root.remove();
    store.releaseTab(tab.id);
  });

  it('reconciles a revocation acknowledgement that arrives after the fail-closed timeout', async() => {
    let acknowledge!: (value: unknown) => void;
    const reconcile = vi.fn();
    const gate = new InternalTabDecisionModeGate('late-ack', () => new Promise(resolve => { acknowledge = resolve; }), true, 5, reconcile);
    await expect(gate.beforeMount('preferences')).resolves.toBe('block');
    expect(gate.isRevoked).toBe(false);
    acknowledge(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(gate.isRevoked).toBe(true);
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('sends each rapid internal-tab mode transition immediately instead of collapsing it in persistence debounce', () => {
    const store = useBrowserTabs();
    const tab = store.createTab('about:blank', { mode: 'conversations' });
    const previous = window.location.href;
    window.history.replaceState({}, '', `/?tabHost=1&tabId=${ tab.id }`);
    const send = vi.mocked(ipcRenderer.send);
    send.mockClear();

    store.updateTab(tab.id, { mode: 'preferences' });
    store.updateTab(tab.id, { mode: 'conversations' });

    expect(send.mock.calls.filter(([channel, id]) => channel === 'internal-tab-view:update' && id === tab.id)).toHaveLength(2);
    store.releaseTab(tab.id);
    window.history.replaceState({}, '', new URL(previous).pathname + new URL(previous).search + new URL(previous).hash);
  });

  it('keeps Paper untrusted until shell activation replaces it with a clean minimal decision host', async() => {
    // risk: a Paper renderer that forges mode=chat must not gain list/resolve rights or seed a new host.
    const owner = shellWindow();
    const id = 'decision-tab';
    const shellEvent = ipcEvent(owner.webContents);
    const activate = state.handlers.get('internal-tab-view:activate')!;
    activate(shellEvent, id, 'main', bounds, { id, mode: 'paper', title: 'Paper' });
    const manager = InternalTabViewManager.getInstance() as any;
    const oldSender = manager.tabs.get(id).view.webContents;
    const forged = { id, mode: 'chat', title: 'Chat', agentChat: { threadId: 'forged' }, content: '<x>', url: 'https://example.test' };
    state.oneWay.get('internal-tab-view:update')!({ sender: oldSender }, id, forged);

    await expect(state.handlers.get('decisions:list')!(ipcEvent(oldSender))).rejects.toThrow('Only the Desktop application can decide.');
    await expect(state.handlers.get('decisions:resolve')!(ipcEvent(oldSender), { id: 'fake', action: 'approved' })).rejects.toThrow('Only the Desktop application can decide.');
        expect(state.resolve).not.toHaveBeenCalled();

    activate(shellEvent, id, 'main', bounds, forged);
    expect(oldSender.close).toHaveBeenCalledOnce();
    const replacement = manager.tabs.get(id).view.webContents;
    expect(manager.isDecisionSurface(oldSender)).toBe(false);
    expect(manager.isDecisionSurface(replacement)).toBe(true);
    const descriptorEvent: any = { sender: replacement, returnValue: undefined };
    state.oneWay.get('internal-tab-view:descriptor')!(descriptorEvent, id);
    expect(descriptorEvent.returnValue).toEqual({ id, mode: 'chat', title: 'Chat' });
  });

  it('does not enroll a routed mode transition when per-tab processes are disabled', async() => {
    const tabs = reactive([{ id: 'decision-tab', mode: 'welcome' }]);
    const activate = vi.fn();
    const stop = watchRoutedInternalTabMode({ processPerTab: false, routePath: () => '/Browser/decision-tab', tabs: () => tabs, activate });
    tabs[0].mode = 'chat';
    await nextTick();
    expect(activate).not.toHaveBeenCalled();
    stop();
  });
});
