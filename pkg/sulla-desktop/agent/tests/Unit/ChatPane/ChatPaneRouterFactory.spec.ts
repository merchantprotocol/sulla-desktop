// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneRouterFactory } from '@pkg/main/chatPane/ChatPaneRouterFactory';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

/**
 * Production wiring: the real factory, the real InternalTabViewManager and the
 * real router. Only Electron and the two database models are replaced, so the
 * spies below sit on the exact BrowserWindow / WebContentsView / tab-manager
 * APIs a focus regression would have to call.
 */
const electron = vi.hoisted(() => ({
  WebContentsView: vi.fn(),
  BrowserWindow:   vi.fn(),
}));
const store = vi.hoisted(() => ({
  parents: new Map<string, string>(),
  history: new Map<string, { thread_id: string }>(),
}));

vi.mock('electron', () => ({
  default:         { session: { fromPartition: () => ({}) }, app: { isPackaged: true }, BrowserWindow: electron.BrowserWindow },
  app:             { isPackaged: true },
  BrowserWindow:   electron.BrowserWindow,
  WebContentsView: electron.WebContentsView,
}));
vi.mock('@pkg/agent/database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: async(threadId: string) => (store.parents.has(threadId) ? { parentThreadId: store.parents.get(threadId) } : null) },
}));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: { getByIds: async(ids: string[]) => new Map(ids.filter(id => store.history.has(id)).map(id => [id, store.history.get(id)!])) },
}));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

class FakeOwnerWindow {
  readonly id = 7;
  readonly focus = vi.fn();
  readonly show = vi.fn();
  readonly moveTop = vi.fn();
  readonly restore = vi.fn();
  readonly setAlwaysOnTop = vi.fn();
  readonly isDestroyed = vi.fn(() => false);
  readonly contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
  readonly webContents = { send: vi.fn(), focus: vi.fn() };
}

class FakeTabView {
  readonly setBounds = vi.fn();
  readonly setVisible = vi.fn();
  readonly webContents = { send: vi.fn(), isDestroyed: vi.fn(() => false), focus: vi.fn(), reload: vi.fn(), loadURL: vi.fn() };
}

const manager = InternalTabViewManager.getInstance();
const managerSpies = (['activate', 'setVisible', 'moveToWindow', 'reload', 'openWorkspaceTab', 'attach'] as const)
  .map(method => vi.spyOn(manager as any, method));

class ProductionDesk {
  readonly owner = new FakeOwnerWindow();
  readonly views = new Map<string, FakeTabView>();

  /** Registers a mounted chat tab the way activate() leaves it, without calling activate(). */
  openChat(tabId: string, threadId: string): FakeTabView {
    const view = new FakeTabView();
    this.views.set(tabId, view);
    store.history.set(tabId, { thread_id: threadId });
    (manager as any).tabs.set(tabId, { view, owner: this.owner, bounds: { x: 0, y: 0, width: 10, height: 10 }, visible: true, crashed: false, transferring: false, activityForwarded: false, descriptor: { id: tabId, mode: 'chat' } });
    return view;
  }

  expectNothingActivated(): void {
    for (const spy of [this.owner.focus, this.owner.show, this.owner.moveTop, this.owner.restore, this.owner.setAlwaysOnTop, this.owner.contentView.addChildView, this.owner.webContents.focus]) expect(spy).not.toHaveBeenCalled();
    for (const view of this.views.values()) for (const spy of [view.webContents.focus, view.setVisible, view.setBounds, view.webContents.loadURL]) expect(spy).not.toHaveBeenCalled();
    for (const spy of managerSpies) expect(spy).not.toHaveBeenCalled();
    expect(electron.WebContentsView).not.toHaveBeenCalled();
    expect(electron.BrowserWindow).not.toHaveBeenCalled();
  }
}

const report = { kind: 'file' as const, fileId: 'file-1', path: 'Projects/demo/report.html', name: 'report.html' };

describe('ChatPaneRouterFactory production wiring never focuses, shows, activates or creates', () => {
  let desk: ProductionDesk;
  beforeEach(() => {
    (manager as any).tabs.clear();
    store.parents.clear();
    store.history.clear();
    for (const spy of managerSpies) spy.mockClear();
    desk = new ProductionDesk();
  });

  it('a hidden worker\'s item reaches the open root chat renderer through the real tab manager with no focus', async() => {
    // risk: focus — the real BrowserWindow and tab-manager APIs must stay untouched while delivering.
    const root = desk.openChat('tab-root', 'thread-root');
    const other = desk.openChat('tab-other', 'thread-other');
    store.parents.set('thread-worker', 'thread-root');

    const result = await ChatPaneRouterFactory.shared().show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'shown', threadId: 'thread-root', tabIds: ['tab-root'] });
    expect(root.webContents.send).toHaveBeenCalledTimes(1);
    expect(root.webContents.send).toHaveBeenCalledWith('chat-pane:show', expect.objectContaining({ threadId: 'thread-root', item: report }));
    expect(other.webContents.send).not.toHaveBeenCalled();
    desk.expectNothingActivated();
  });

  it('when the root chat is not open, nothing is sent, created or brought forward', async() => {
    // risk: focus — a chat that isn't on screen must not be opened, created or activated.
    const other = desk.openChat('tab-other', 'thread-other');
    store.parents.set('thread-worker', 'thread-root');

    const result = await ChatPaneRouterFactory.shared().show({ callerThreadId: 'thread-worker', scope: 'ancestry', item: report });

    expect(result).toMatchObject({ status: 'recorded_not_visible', threadId: 'thread-root' });
    expect(other.webContents.send).not.toHaveBeenCalled();
    expect(desk.owner.webContents.send).not.toHaveBeenCalled();
    desk.expectNothingActivated();
  });
});
