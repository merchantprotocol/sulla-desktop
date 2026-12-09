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

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { InlineBrowserSessionServicePort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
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
  const owner = { id: 12, isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } };
  const shellSender = owner.webContents;
  const firstHost = { isDestroyed: () => false, send: vi.fn() };
  const secondHost = { isDestroyed: () => false, send: vi.fn() };
  const utilityHost = { isDestroyed: () => false, send: vi.fn() };
  const sessionsList = [snapshot('session-1', 'root-1'), snapshot('session-2', 'root-2')];
  let updated: ((value: InlineBrowserSessionSnapshot) => void) | undefined;
  const sessions = {
    snapshot: (sessionId: string) => sessionsList.find(item => item.sessionId === sessionId) ?? null,
    ownerWindowId: () => owner.id,
    listForThread: (threadId: string) => sessionsList.filter(item => item.rootThreadId === threadId),
    onUpdated: (listener: typeof updated) => { updated = listener; return vi.fn(); },
    takeControl: vi.fn(() => true), handBack: vi.fn(() => true), close: vi.fn(() => true),
    openInTab: vi.fn(async() => ({ tabId: 'opened-tab' })), setPlacement: vi.fn(() => true),
  } as unknown as InlineBrowserSessionServicePort;
  const hosts = {
    chatTabHosts: () => [
      { tabId: 'tab-1', contents: firstHost, descriptor: { mode: 'chat', agentChat: { threadId: 'root-1' } } },
      { tabId: 'tab-2', contents: secondHost, descriptor: { mode: 'chat', agentChat: { threadId: 'root-2' } } },
    ],
  };
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const context = { ipc: { handle: (channel: string, handler: (...args: any[]) => unknown) => handlers.set(channel, handler) } } as never;
  const senderWindow = (sender: unknown) => [shellSender, firstHost, secondHost, utilityHost].includes(sender as never) ? owner as never : null;
  const ipc = new InlineBrowserSessionIpc(sessions, hosts as never, { getByIds: async() => new Map() }, senderWindow, { fromId: () => owner as never });

  return { owner, shellSender, firstHost, secondHost, utilityHost, sessions, sessionsList, handlers, context, ipc, getUpdated: () => updated };
}

describe('InlineBrowserSessionIpc', () => {
  it('limits chat-host list and control requests to the host thread while retaining shell window ownership', async() => { // risk: one chat tab reads or takes control of another chat's browser session
    const state = harness();
    await state.ipc.register(state.context);
    const list = state.handlers.get('inline-browser:list')!;
    const takeControl = state.handlers.get('inline-browser:take-control')!;

    await expect(list({ sender: state.firstHost }, 'root-1')).resolves.toEqual([state.sessionsList[0]]);
    await expect(list({ sender: state.firstHost }, 'root-2')).resolves.toEqual([]);
    await expect(takeControl({ sender: state.firstHost }, 'session-2')).rejects.toThrow('not owned by this chat');
    expect(state.sessions.takeControl).not.toHaveBeenCalled();

    await expect(takeControl({ sender: state.shellSender }, 'session-2')).resolves.toBe(true);
    expect(state.sessions.takeControl).toHaveBeenCalledWith('session-2');
  });

  it('rejects non-chat tab hosts even when they share the owner window', async() => { // risk: a utility tab controls a browser owned by a different chat in the same window
    const state = harness();
    await state.ipc.register(state.context);
    const list = state.handlers.get('inline-browser:list')!;
    const takeControl = state.handlers.get('inline-browser:take-control')!;

    await expect(list({ sender: state.utilityHost }, 'root-1')).resolves.toEqual([]);
    await expect(takeControl({ sender: state.utilityHost }, 'session-1')).rejects.toThrow('Untrusted inline browser caller');
    expect(state.sessions.takeControl).not.toHaveBeenCalled();
  });

  it('broadcasts a session update to its owning shell and only the matching chat tab host', async() => { // risk: default per-tab-process chat never receives live session changes or another chat's state
    const state = harness();
    await state.ipc.register(state.context);

    state.getUpdated()?.(state.sessionsList[0]);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(state.owner.webContents.send).toHaveBeenCalledWith('inline-browser:session-updated', state.sessionsList[0]);
    expect(state.firstHost.send).toHaveBeenCalledWith('inline-browser:session-updated', state.sessionsList[0]);
    expect(state.secondHost.send).not.toHaveBeenCalled();
  });
});
