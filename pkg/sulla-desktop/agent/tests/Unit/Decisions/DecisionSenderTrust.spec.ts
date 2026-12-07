// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouter, createWebHashHistory } from 'vue-router';

import { initSullaApprovalEvents } from '@pkg/main/sullaApprovalEvents';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

// Electron's BrowserWindow.fromWebContents only knows a window's own renderer (and, for <webview>
// guests, the embedding window). It does not return the window for a WebContentsView chat tab.
const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  windows:  [] as any[],
  guests:   new Map<any, any>(),
  changed:  vi.fn(),
  list:     vi.fn(),
  resolve:  vi.fn(),
}));

vi.mock('electron', () => {
  const BrowserWindow = {
    fromWebContents: (contents: any) => harness.windows.find(window => window.webContents === contents) ?? harness.guests.get(contents) ?? null,
    getAllWindows:   () => harness.windows,
  };
  class WebContentsView {
    webContents: any = { loadURL: vi.fn(), on: vi.fn(), isDestroyed: () => false, close: vi.fn(), send: vi.fn() };
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
  }
  const electron = { app: { isPackaged: true }, BrowserWindow, WebContentsView };
  return { ...electron, default: electron };
});
vi.mock('@pkg/window', () => ({ windowMapping: { 'main-agent': 1 } }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { subscribe: vi.fn(listener => { harness.changed.mockImplementation(listener); return () => undefined }), list: harness.list, resolve: harness.resolve, listForConversation: harness.list } }));
vi.mock('@pkg/agent/tools/toolRuntime', () => ({ toolRuntime: { start: vi.fn() } }));
vi.mock('@pkg/agent/services/DecisionExpirySweeper', () => ({ DecisionExpirySweeper: class { start() {} } }));
vi.mock('@pkg/agent/tools', () => ({ toolRegistry: { getCategories: () => [], getToolNamesForCategory: () => [], getToolDescription: () => '' } }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: (name: string, handler: (...args: any[]) => any) => harness.handlers.set(name, handler) }) }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { error: vi.fn() } } }));
vi.mock('@pkg/main/FilesPublishDecisionApplier', () => ({ FilesPublishDecisionApplier: class { start() {} } }));

const APP_PAGE = 'app://./agent.html';

function makeOwner(id: number) {
  const mainFrame = { url: APP_PAGE };
  const window = { id, isDestroyed: () => false, once: vi.fn(), webContents: { mainFrame, send: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
  harness.windows.push(window);
  return window;
}

/** The real sender shape of a chat tab: a WebContentsView registered by InternalTabViewManager. */
function chatTabSender(owner: any, url?: string, mode = 'chat') {
  const manager = InternalTabViewManager.getInstance() as any;
  const id = `decision-${ manager.tabs.size }`;
  manager.activate(owner, id, 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode });
  const sender = manager.tabs.get(id).view.webContents;
  sender.mainFrame = { url: url ?? sender.loadURL.mock.calls[0][0] };
  return sender;
}

const eventFrom = (sender: any, senderFrame = sender.mainFrame) => ({ sender, senderFrame }) as any;
const answer = { id: 'decision-1', action: 'approved', note: 'I reviewed this and approve it.' };

/** Boot the shipped hash-history mode and mirror its live URL into Electron's mainFrame. */
async function bootHostedRouter(sender: any) {
  window.history.replaceState(null, '', '/');
  const router = createRouter({
    history: createWebHashHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { template: '<div />' } }],
  });
  const bootUrl = sender.loadURL.mock.calls[0][0] as string;
  router.afterEach(() => { sender.mainFrame.url = `${ bootUrl }${ window.location.hash }`; });
  await router.push('/chat');
  await router.isReady();
  return router;
}

describe('who may read and answer waiting-on-you decisions', () => {
  beforeEach(() => {
    (InternalTabViewManager.getInstance() as any).tabs.clear();
    harness.handlers.clear();
    harness.windows.length = 0;
    harness.guests.clear();
    vi.clearAllMocks();
    harness.list.mockResolvedValue([]);
    harness.resolve.mockResolvedValue({ settled: true });
    initSullaApprovalEvents();
  });

  it('lets the chat tab (its own WebContentsView) list and answer decisions', async() => {
    // risk: the human cannot answer any For You / inline / Decide card from a chat tab
    const sender = chatTabSender(makeOwner(11));
    const router = await bootHostedRouter(sender);
    expect(sender.mainFrame.url).toBe(`${ sender.loadURL.mock.calls[0][0] }#/chat`);

    await expect(harness.handlers.get('decisions:list')!(eventFrom(sender))).resolves.toEqual([]);
    await expect(harness.handlers.get('decisions:conversation')!(eventFrom(sender), 'thread-1')).resolves.toEqual([]);
    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(sender), answer)).resolves.toEqual({ settled: true });
    expect(harness.resolve).toHaveBeenCalledWith(answer, { kind: 'human' });
    harness.changed(answer);
    expect(sender.send).toHaveBeenCalledWith('decisions:changed', answer);
    router.afterEach(() => undefined);
  });

  it('gives only the verified shell a number-only pending count and event refresh', async() => {
    // risk: the shell badge must work without granting the shell decision records or access to list/resolve.
    const shell = makeOwner(1);
    const now = Date.now();
    const records: any[] = [
      { id: 'live-question', kind: 'question', status: 'pending', attention: 'active', expiresAt: now + 60_000 },
      { id: 'answered-question', kind: 'question', status: 'answered', attention: 'answered', expiresAt: now + 60_000 },
    ];
    harness.list.mockResolvedValue(records);
    const count = harness.handlers.get('decisions:pending-count')!;
    const expected = new DecisionActionability({ now: () => now }).filterHumanActionable(records, now).length;

    await expect(count(eventFrom(shell.webContents))).resolves.toBe(expected);
    await expect(harness.handlers.get('decisions:list')!(eventFrom(shell.webContents))).rejects.toThrow('Only the Desktop application can decide.');

    const host = chatTabSender(makeOwner(12));
    const helper = makeOwner(18);
    await expect(count(eventFrom(host))).rejects.toThrow('Only the Desktop application can read the decision count.');
    await expect(count(eventFrom(helper.webContents))).rejects.toThrow('Only the Desktop application can read the decision count.');
    shell.webContents.mainFrame.url = `${ APP_PAGE }?tabHost=1`;
    await expect(count(eventFrom(shell.webContents))).rejects.toThrow('Only the Desktop application can read the decision count.');
    shell.webContents.mainFrame.url = APP_PAGE;
    await expect(count(eventFrom(shell.webContents, { url: APP_PAGE }))).rejects.toThrow('Only the Desktop application can read the decision count.');

    harness.changed(records[0]);
    expect(shell.webContents.send).toHaveBeenCalledWith('decisions:count-changed');
    expect(shell.webContents.send.mock.calls.find(([channel]) => channel === 'decisions:count-changed')).toEqual(['decisions:count-changed']);
    expect(helper.webContents.send).not.toHaveBeenCalledWith('decisions:count-changed');
  });

  it('accepts only a same-document hash route while retaining the full boot query', async() => {
    const sender = chatTabSender(makeOwner(19));
    const router = await bootHostedRouter(sender);
    const list = harness.handlers.get('decisions:list')!;

    await expect(list(eventFrom(sender))).resolves.toEqual([]);
    const pinned = new URL(sender.loadURL.mock.calls[0][0]);
    const changedQuery = new URL(sender.mainFrame.url);
    changedQuery.searchParams.set('startupId', 'different-startup');
    sender.mainFrame.url = changedQuery.href;
    await expect(list(eventFrom(sender))).rejects.toThrow('Only the Desktop application can decide.');

    const changedPath = new URL(sender.mainFrame.url);
    changedPath.pathname = '/other.html';
    changedPath.search = pinned.search;
    sender.mainFrame.url = changedPath.href;
    await expect(list(eventFrom(sender))).rejects.toThrow('Only the Desktop application can decide.');
    router.afterEach(() => undefined);
  });

  it('lets a chat tab that is not on screen answer', async() => {
    // risk: an answer sent while the tab is detached (switched away) must not be refused
    const owner = makeOwner(12);
    const sender = chatTabSender(owner);
    (InternalTabViewManager.getInstance() as any).tabs.forEach((tab: any) => { if (tab.view.webContents === sender) tab.visible = false; });

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(sender), answer)).resolves.toEqual({ settled: true });
  });

  it('allows the hosted Decide page but refuses a window shell and helper windows', async() => {
    const owner = makeOwner(13);
    const decide = chatTabSender(owner, undefined, 'decide');
    const helper = makeOwner(17);
    helper.webContents.mainFrame.url = 'file:///bundled/heartbeat-notification.html';
    const resolve = harness.handlers.get('decisions:resolve')!;

    await expect(resolve(eventFrom(decide), answer)).resolves.toEqual({ settled: true });
    await expect(resolve(eventFrom(owner.webContents), answer)).rejects.toThrow('Only the Desktop application can decide.');
    await expect(resolve(eventFrom(helper.webContents), answer)).rejects.toThrow('Only the Desktop application can decide.');
  });

  it('uses the same current-document boundary for decision broadcasts', async() => {
    const owner = makeOwner(18);
    const chat = chatTabSender(owner);
    const decide = chatTabSender(owner, undefined, 'decide');
    const paper = chatTabSender(owner, undefined, 'paper');
    const workflow = chatTabSender(owner, undefined, 'routines');
    const repurposed = chatTabSender(owner);
    const navigated = chatTabSender(owner, `${ APP_PAGE }?tabHost=1&tabId=some-other-tab`);
    const manager = InternalTabViewManager.getInstance() as any;
    const paperId = [...manager.tabs].find(([, tab]) => tab.view.webContents === paper)[0];

    manager.notifyTabUpdate(paper, paperId, { mode: 'chat' });
    const repurposedId = [...manager.tabs].find(([, tab]) => tab.view.webContents === repurposed)[0];
    manager.notifyTabUpdate(repurposed, repurposedId, { mode: 'paper' });
    manager.notifyTabUpdate(repurposed, repurposedId, { mode: 'chat' });
    for (const sender of [paper, workflow, navigated, repurposed]) {
      await expect(harness.handlers.get('decisions:list')!(eventFrom(sender))).rejects.toThrow('Only the Desktop application can decide.');
    }
    harness.changed(answer);

    for (const sender of [chat, decide]) expect(sender.send).toHaveBeenCalledWith('decisions:changed', answer);
    for (const sender of [paper, workflow, navigated, repurposed, owner.webContents]) expect(sender.send).not.toHaveBeenCalledWith('decisions:changed', answer);
  });

  it('refuses a web page in an agent browser tab', async() => {
    // risk: authorization — an agent-driven page must never answer its own approval
    const sender = { mainFrame: { url: 'https://example.test/approve' } };

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(sender), answer)).rejects.toThrow('Only the Desktop application can decide.');
    await expect(harness.handlers.get('decisions:list')!(eventFrom(sender))).rejects.toThrow('Only the Desktop application can decide.');
  });

  it('refuses an unregistered renderer even when it shows an app page', async() => {
    // risk: authorization — the URL alone never proves the sender is Sulla's own UI
    const sender = { mainFrame: { url: APP_PAGE } };

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(sender), answer)).rejects.toThrow('Only the Desktop application can decide.');
  });

  it('refuses a <webview> guest embedded in a Desktop window', async() => {
    // risk: authorization — a guest resolves to its embedding window but is not that window's own page
    const owner = makeOwner(14);
    const guest = { mainFrame: { url: APP_PAGE } };
    harness.guests.set(guest, owner);

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(guest), answer)).rejects.toThrow('Only the Desktop application can decide.');
  });

  it('refuses a sub-frame of a chat tab and a chat tab that navigated to the web', async() => {
    // risk: authorization — embedded or navigated content inside a trusted tab cannot decide
    const owner = makeOwner(15);
    const tab = chatTabSender(owner);
    const navigated = chatTabSender(owner, 'https://example.test/');

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(tab, { url: APP_PAGE }), answer)).rejects.toThrow('Only the Desktop application can decide.');
    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(navigated), answer)).rejects.toThrow('Only the Desktop application can decide.');
    expect(harness.resolve).not.toHaveBeenCalled();
  });

  it('refuses a tab view showing any page other than the bundled agent page', async() => {
    // risk: authorization — a tab view that navigated to a local file or another app page is not the Sulla UI
    const owner = makeOwner(16);

    for (const url of ['file:///Users/someone/agent-written.html', 'app://./other.html', 'app://evil/agent.html']) {
      await expect(harness.handlers.get('decisions:resolve')!(eventFrom(chatTabSender(owner, url)), answer)).rejects.toThrow('Only the Desktop application can decide.');
    }
    expect(harness.resolve).not.toHaveBeenCalled();
  });
});
