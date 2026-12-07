// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { initSullaApprovalEvents } from '@pkg/main/sullaApprovalEvents';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

// Electron's BrowserWindow.fromWebContents only knows a window's own renderer (and, for <webview>
// guests, the embedding window). It does not return the window for a WebContentsView chat tab.
const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  windows:  [] as any[],
  guests:   new Map<any, any>(),
  list:     vi.fn(),
  resolve:  vi.fn(),
}));

vi.mock('electron', () => {
  const BrowserWindow = {
    fromWebContents: (contents: any) => harness.windows.find(window => window.webContents === contents) ?? harness.guests.get(contents) ?? null,
    getAllWindows:   () => [],
  };
  class WebContentsView {
    webContents: any = { loadURL: vi.fn(), on: vi.fn(), isDestroyed: () => false, close: vi.fn(), send: vi.fn() };
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
  }
  const electron = { app: { isPackaged: true }, BrowserWindow, WebContentsView };
  return { ...electron, default: electron };
});
vi.mock('@pkg/window', () => ({ windowMapping: {} }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { subscribe: vi.fn(() => () => undefined), list: harness.list, resolve: harness.resolve, listForConversation: harness.list } }));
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
function chatTabSender(owner: any, url = `${ APP_PAGE }?tabHost=1&tabId=t&windowKey=main`) {
  const manager = InternalTabViewManager.getInstance() as any;
  manager.activate(owner, `decide-${ Math.random() }`, 'main', { x: 0, y: 0, width: 20, height: 20 });
  const sender = manager.tabs.get([...manager.tabs.keys()].at(-1)).view.webContents;
  sender.mainFrame = { url };
  return sender;
}

const eventFrom = (sender: any, senderFrame = sender.mainFrame) => ({ sender, senderFrame }) as any;
const answer = { id: 'decision-1', status: 'approved' };

describe('who may read and answer waiting-on-you decisions', () => {
  beforeEach(() => {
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

    await expect(harness.handlers.get('decisions:list')!(eventFrom(sender))).resolves.toEqual([]);
    await expect(harness.handlers.get('decisions:conversation')!(eventFrom(sender), 'thread-1')).resolves.toEqual([]);
    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(sender), answer)).resolves.toEqual({ settled: true });
    expect(harness.resolve).toHaveBeenCalledWith(answer, { kind: 'human' });
  });

  it('lets a chat tab that is not on screen answer', async() => {
    // risk: an answer sent while the tab is detached (switched away) must not be refused
    const owner = makeOwner(12);
    const sender = chatTabSender(owner);
    (InternalTabViewManager.getInstance() as any).tabs.forEach((tab: any) => { if (tab.view.webContents === sender) tab.visible = false; });

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(sender), answer)).resolves.toEqual({ settled: true });
  });

  it('still lets a Desktop window answer from its own page', async() => {
    // risk: the window-hosted Decide page keeps working
    const owner = makeOwner(13);

    await expect(harness.handlers.get('decisions:resolve')!(eventFrom(owner.webContents), answer)).resolves.toEqual({ settled: true });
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
