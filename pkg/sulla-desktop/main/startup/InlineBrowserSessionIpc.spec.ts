// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { once: vi.fn(), on: vi.fn(), off: vi.fn(), getPath: () => '/tmp', quit: vi.fn(), isPackaged: false };
  return { default: { app, BrowserWindow: { fromId: vi.fn() } }, app, BrowserWindow: { fromId: vi.fn() }, WebContentsView: class {} };
});
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(() => null) }));
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({ inlineBrowserSessionService: {} }));
vi.mock('@pkg/window/internalTabViewManager', () => ({ InternalTabViewManager: { getInstance: () => ({ chatTabHosts: () => [] }) } }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: { getByIds: vi.fn(async() => new Map()) } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {} }));

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { InlineBrowserSessionServicePort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import { InlineBrowserSessionStore, type InlineBrowserSessionIpc as RendererInlineBrowserSessionIpc } from '@pkg/pages/chat/services/browser/InlineBrowserSessionStore';
import { InlineBrowserCardExpansionState, InlineBrowserTranscriptProjection } from '@pkg/pages/chat/services/browser/InlineBrowserTranscriptProjection';
import { InlineBrowserSessionIpc } from './InlineBrowserSessionIpc';

const snapshot = (sessionId: string, rootThreadId: string): InlineBrowserSessionSnapshot => ({
  sessionId,
  rootThreadId,
  executionThreadId: rootThreadId,
  agentId: 'agent-1',
  url: `https://${rootThreadId}.example.com/`,
  title: rootThreadId,
  lastAction: 'Opened page',
  lastActionAt: 1,
  status: 'acting',
  placement: 'chat',
  createdAt: 1,
});

function harness() {
  let ownerDestroyed = false;
  const owner = { id: 12, isDestroyed: () => ownerDestroyed, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const otherWindow = { id: 13, isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const shellSender = owner.webContents;
  const firstHost = { isDestroyed: () => false, send: vi.fn() };
  const secondHost = { isDestroyed: () => false, send: vi.fn() };
  const unindexedHost = { isDestroyed: () => false, send: vi.fn() };
  const unregisteredHost = { isDestroyed: () => false, send: vi.fn() };
  const utilityHost = { isDestroyed: () => false, send: vi.fn() };
  const unlistedSender = { isDestroyed: () => false, send: vi.fn() };
  const sessionsList = [snapshot('session-1', 'root-1'), snapshot('session-2', 'root-2')];
  let updated: ((value: InlineBrowserSessionSnapshot) => void) | undefined;
  const sessions = {
    snapshot: (sessionId: string) => sessionsList.find(item => item.sessionId === sessionId) ?? null,
    ownerWindowId: (sessionId: string) => sessionsList.some(item => item.sessionId === sessionId) ? owner.id : null,
    listForThread: (threadId: string) => sessionsList.filter(item => item.rootThreadId === threadId),
    onUpdated: (listener: typeof updated) => { updated = listener; return vi.fn(); },
    takeControl: vi.fn(() => true), handBack: vi.fn(() => true), close: vi.fn(() => true),
    openInTab: vi.fn(async() => ({ tabId: 'opened-tab' })), setPlacement: vi.fn(() => true),
  } as unknown as InlineBrowserSessionServicePort;
  const hosts = {
    chatTabHosts: () => [
      { tabId: 'tab-1', contents: firstHost, descriptor: { mode: 'chat', agentChat: { threadId: 'root-1' } } },
      { tabId: 'tab-2', contents: secondHost, descriptor: { mode: 'chat', agentChat: { threadId: 'root-2' } } },
      { tabId: 'cdp-chat-tab', contents: unindexedHost, descriptor: { mode: 'chat' } },
      { tabId: 'unregistered-chat-tab', contents: unregisteredHost, descriptor: { mode: 'chat' } },
    ],
  };
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const context = { ipc: { handle: (channel: string, handler: (...args: any[]) => unknown) => handlers.set(channel, handler) } } as never;
  const senderWindow = (sender: unknown) => {
    if ([shellSender, firstHost, secondHost, unindexedHost, unregisteredHost, utilityHost].includes(sender as never)) return owner as never;
    if (sender === otherWindow.webContents) return otherWindow as never;
    return null;
  };
  const windows = { fromId: (id: number) => id === owner.id ? owner as never : id === otherWindow.id ? otherWindow as never : null };
  const ipc = new InlineBrowserSessionIpc(sessions, hosts as never, { getByIds: async() => new Map() }, senderWindow, windows);

  return {
    owner,
    otherWindow,
    shellSender,
    firstHost,
    secondHost,
    unindexedHost,
    unregisteredHost,
    utilityHost,
    unlistedSender,
    sessions,
    sessionsList,
    handlers,
    context,
    ipc,
    destroyOwner: () => { ownerDestroyed = true; },
    getUpdated: () => updated,
  };
}

describe('InlineBrowserSessionIpc', () => {
  it('lets another window and chat control a session by id', async() => { // risk: session controls are needlessly unavailable outside the owner chat/window
    const state = harness();
    await state.ipc.register(state.context);
    const takeControl = state.handlers.get('inline-browser:take-control')!;
    const handBack = state.handlers.get('inline-browser:hand-back')!;
    const close = state.handlers.get('inline-browser:close')!;
    const setPlacement = state.handlers.get('inline-browser:set-placement')!;

    await expect(takeControl({ sender: state.otherWindow.webContents }, 'session-1')).resolves.toBe(true);
    await expect(handBack({ sender: state.secondHost }, 'session-1')).resolves.toBe(true);
    await expect(setPlacement({ sender: state.secondHost }, 'session-1', 'pane')).resolves.toBe(true);
    await expect(close({ sender: state.otherWindow.webContents }, 'session-1')).resolves.toBe(true);

    expect(state.sessions.takeControl).toHaveBeenCalledWith('session-1');
    expect(state.sessions.handBack).toHaveBeenCalledWith('session-1');
    expect(state.sessions.setPlacement).toHaveBeenCalledWith('session-1', 'pane');
    expect(state.sessions.close).toHaveBeenCalledWith('session-1', true);
  });

  it('lists a thread’s sessions for any caller and returns an empty list for an empty thread id', async() => { // risk: list results are hidden based on the caller window or chat
    const state = harness();
    await state.ipc.register(state.context);
    const list = state.handlers.get('inline-browser:list')!;

    await expect(list({ sender: state.secondHost }, 'root-1')).resolves.toEqual([state.sessionsList[0]]);
    await expect(list({ sender: state.unlistedSender }, 'root-2')).resolves.toEqual([state.sessionsList[1]]);
    await expect(list({ sender: state.unlistedSender }, '   ')).resolves.toEqual([]);
    await expect(list({ sender: state.unlistedSender }, 42 as unknown as string)).resolves.toEqual([]);
  });

  it('reports missing or closed sessions before running a control action', async() => {
    const state = harness();
    state.sessionsList.push({ ...snapshot('session-closed', 'root-closed'), status: 'closed' });
    await state.ipc.register(state.context);
    const takeControl = state.handlers.get('inline-browser:take-control')!;
    const openInTab = state.handlers.get('inline-browser:open-in-tab')!;

    await expect(takeControl({ sender: state.unlistedSender }, 'missing-session')).rejects.toThrow('Inline browser session not found');
    await expect(takeControl({ sender: state.unlistedSender }, 'session-closed')).rejects.toThrow('Inline browser session is closed');
    await expect(openInTab({ sender: state.unlistedSender }, 'session-closed')).rejects.toThrow('Inline browser session is closed');
    expect(state.sessions.takeControl).not.toHaveBeenCalled();
    expect(state.sessions.openInTab).not.toHaveBeenCalled();

    state.sessions.openInTab = vi.fn(async() => null);
    await expect(openInTab({ sender: state.unlistedSender }, 'session-1')).rejects.toThrow('Inline browser session is closed');
    expect(state.sessions.openInTab).toHaveBeenCalledWith('session-1');
  });

  it('reports when the session owner window has been destroyed', async() => {
    const state = harness();
    state.destroyOwner();
    await state.ipc.register(state.context);
    const takeControl = state.handlers.get('inline-browser:take-control')!;

    await expect(takeControl({ sender: state.unlistedSender }, 'session-1')).rejects.toThrow('Inline browser session owner window is closed');
    expect(state.sessions.takeControl).not.toHaveBeenCalled();
  });

  it('rejects invalid placement values without changing the session', async() => {
    const state = harness();
    await state.ipc.register(state.context);
    const setPlacement = state.handlers.get('inline-browser:set-placement')!;

    await expect(setPlacement({ sender: state.unlistedSender }, 'session-1', 'sidecar')).rejects.toThrow('Invalid inline browser placement');
    expect(state.sessions.setPlacement).not.toHaveBeenCalled();
  });

  it('routes a session update to a chat whose live thread was registered before its descriptor/history row', async() => { // risk: a new/CDP-created chat misses the only live event before its thread is persisted
    const state = harness();
    await state.ipc.register(state.context);
    const list = state.handlers.get('inline-browser:list')!;
    await expect(list({ sender: state.unindexedHost }, 'root-1')).resolves.toEqual([state.sessionsList[0]]);

    state.getUpdated()?.(state.sessionsList[0]);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(state.owner.webContents.send).toHaveBeenCalledWith('inline-browser:session-updated', state.sessionsList[0]);
    expect(state.firstHost.send).toHaveBeenCalledWith('inline-browser:session-updated', state.sessionsList[0]);
    expect(state.secondHost.send).not.toHaveBeenCalled();
    expect(state.unindexedHost.send).toHaveBeenCalledWith('inline-browser:session-updated', state.sessionsList[0]);
    expect(state.unregisteredHost.send).not.toHaveBeenCalled();
  });

  it('projects a session update from the live transcript host registration through the real store/projection path', async() => { // risk: transcript visibility — the session must render even before a CDP-created chat has a history row
    const state = harness();
    await state.ipc.register(state.context);
    let rendererListener: ((event: unknown, value: InlineBrowserSessionSnapshot) => void) | undefined;
    const rendererIpc = {
      invoke: vi.fn(async(channel: string, rootThreadId: string) => state.handlers.get(channel)?.({ sender: state.unindexedHost }, rootThreadId) ?? []),
      on: vi.fn((_channel: string, listener: typeof rendererListener) => { rendererListener = listener; }),
      removeListener: vi.fn(),
    } as unknown as RendererInlineBrowserSessionIpc;
    const store = new InlineBrowserSessionStore(rendererIpc);
    state.unindexedHost.send.mockImplementation((channel, value) => {
      if (channel === 'inline-browser:session-updated') rendererListener?.({}, value as InlineBrowserSessionSnapshot);
    });

    const session = state.sessionsList[0];
    state.sessionsList.splice(0, 1);
    await store.load('root-1');
    state.sessionsList.push(session);
    state.getUpdated()?.(session);
    await new Promise(resolve => setTimeout(resolve, 0));

    const sessions = store.forThread('root-1');
    const expansion = new InlineBrowserCardExpansionState();
    expansion.sync(sessions, 'root-1');
    const rows = new InlineBrowserTranscriptProjection().project([], sessions, 'root-1', expansion);
    expect(rows.map(row => row.id)).toEqual(['inline-browser:session-1']);
    expect(store.forThread('root-2')).toEqual([]);
    store.dispose();
  });
});
