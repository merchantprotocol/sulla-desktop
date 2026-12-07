// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive, ref } from 'vue';

import { initSullaApprovalEvents } from '@pkg/main/sullaApprovalEvents';
import { InternalTabViewIpc } from '@pkg/main/startup/InternalTabViewIpc';
import { applyInternalTabUpdate, watchRoutedInternalTabMode } from '@pkg/pages/AgentRouterInternalTabEnrollment';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  oneWay: new Map<string, (...args: any[]) => any>(),
  windows: [] as any[],
  views: [] as any[],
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
  const electron = { app: { isPackaged: true }, BrowserWindow, WebContentsView, ipcMain };
  return { ...electron, default: electron };
});

vi.mock('@pkg/window', () => ({ windowMapping: { 'main-agent': 1 } }));
vi.mock('@pkg/main/startup/AppStartupTelemetry', () => ({ AppStartupTelemetry: { startupId: 'test-startup' } }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: {} }));
vi.mock('@pkg/main/startup/OwnerChatNavigationService', () => ({ OwnerChatNavigationService: class { register() {} } }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: (name: string, handler: (...args: any[]) => any) => state.handlers.set(name, handler) }) }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: {
  subscribe: vi.fn(() => () => undefined), list: state.list, resolve: state.resolve,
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

describe('shell-driven internal tab decision enrollment', () => {
  beforeEach(async() => {
    state.handlers.clear();
    state.oneWay.clear();
    state.windows.length = 0;
    state.views.length = 0;
    state.list.mockReset().mockResolvedValue([]);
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
