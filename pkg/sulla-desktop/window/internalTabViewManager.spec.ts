// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default: { app: { isPackaged: false } },
  app: { isPackaged: false },
  WebContentsView: class {
    constructor(public options: any) {}
    webContents = {
      loadURL: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      setBackgroundThrottling: vi.fn(),
      on: vi.fn((event: string, listener: (...args: any[]) => void) => { (this as any).webContents.listeners[event] = listener; }),
      listeners: {} as Record<string, (...args: any[]) => void>,
      isDestroyed: () => false,
      focus:       vi.fn(),
      close: vi.fn(),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      isFocused: vi.fn(() => false),
    };
    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();
  },
}));

import { InternalTabViewManager } from './internalTabViewManager';

const ownerWindow = (id: number) => ({
  id,
  isDestroyed: () => false,
  once: vi.fn(),
  webContents: { send: vi.fn() },
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
});
const manager = () => new (InternalTabViewManager as any)() as InternalTabViewManager;

describe('InternalTabViewManager', () => {
  it('forwards initial chat activity through owner readiness, transfer, and teardown', () => {
    // risk: isolated chats lose Needs-you state while the shell is starting or after tear-off
    const source = ownerWindow(205);
    const target = ownerWindow(206);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 20, height: 20 };
    instance.activate(source, 'chat-tab', 'main', bounds, { id: 'chat-tab', mode: 'chat' });
    const tab = instance.tabs.get('chat-tab');
    instance.setVisible(source, 'chat-tab', false);
    instance.markChromeReady(source);
    expect(source.webContents.send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat-tab', false, {
      state: 'idle', detail: 'nothing running or scheduled',
    });

    source.webContents.send.mockClear();
    const attention = {
      state:  'you',
      detail: 'Approve deployment',
    };
    instance.notifyChatRunning(tab.view.webContents, 'chat-tab', false, attention);
    expect(source.webContents.send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat-tab', false, attention);

    target.webContents.send.mockClear();
    instance.moveToWindow('chat-tab', target);
    expect(target.webContents.send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat-tab', false, attention);
    target.webContents.send.mockClear();
    instance.markChromeReady(target);
    expect(target.webContents.send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat-tab', false, attention);

    target.webContents.send.mockClear();
    instance.destroy(target, 'chat-tab');
    expect(target.webContents.send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat-tab', false, {
      state:  'idle',
      detail: 'nothing running or scheduled',
    });
  });

  it('broadcasts decision changes to isolated chat tabs but not unrelated tabs', () => {
    // risk: stale Needs-you tab badges when the decision is settled from another renderer.
    const owner = ownerWindow(207);
    const instance = manager() as any;
    instance.activate(owner, 'chat-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'chat' });
    instance.activate(owner, 'browser-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'browser' });
    const record = { id: 'settled-question', conversationId: 'chat-thread', kind: 'question', status: 'answered' };

    instance.broadcastDecisionChanged(record);

    expect(instance.tabs.get('chat-tab').view.webContents.send).toHaveBeenCalledWith('decisions:changed', record);
    expect(instance.tabs.get('browser-tab').view.webContents.send).not.toHaveBeenCalledWith('decisions:changed', record);
  });

  it('asks chat stores to rehydrate decisions when the host shell reloads', () => {
    // risk: previously cached attention survives a shell reload without an open question.
    const owner = ownerWindow(208);
    const instance = manager() as any;
    instance.activate(owner, 'chat-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'chat' });
    instance.activate(owner, 'files-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'files' });

    instance.markChromeReady(owner);

    expect(instance.tabs.get('chat-tab').view.webContents.send).toHaveBeenCalledWith('decisions:refresh');
    expect(instance.tabs.get('files-tab').view.webContents.send).not.toHaveBeenCalledWith('decisions:refresh');
  });

  it.each([true, false])('preserves rich activity across boolean events and transfer (legacy first: %s)', legacyFirst => {
    const source = ownerWindow(215);
    const target = ownerWindow(216);
    const instance = manager() as any;
    instance.activate(source, 'chat-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'chat' });
    const sender = instance.tabs.get('chat-tab').view.webContents;
    const working = { state: 'working', detail: 'Child agent is working' };
    const attention = { state: 'you', detail: 'Reply requested' };
    if (legacyFirst) instance.notifyChatRunning(sender, 'chat-tab', true);
    instance.notifyChatRunning(sender, 'chat-tab', true, working);
    instance.notifyChatRunning(sender, 'chat-tab', false);
    expect(source.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:chat-running', 'chat-tab', false, working);

    instance.moveToWindow('chat-tab', target);
    instance.markChromeReady(target);
    expect(target.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:chat-running', 'chat-tab', false, working);
    instance.notifyChatRunning(sender, 'chat-tab', false, attention);
    instance.notifyChatRunning(sender, 'chat-tab', true);
    expect(target.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:chat-running', 'chat-tab', true, attention);
  });

  it('forwards a browser dot change even when chat activity text is unchanged', () => {
    // risk: background chat tabs miss browser loading/needs-you/error changes when agent activity is steady
    const owner = ownerWindow(217);
    const instance = manager() as any;
    instance.activate(owner, 'chat-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'chat' });
    const sender = instance.tabs.get('chat-tab').view.webContents;
    const working = { state: 'working', detail: 'Agent is working' };
    instance.notifyChatRunning(sender, 'chat-tab', true, working);
    owner.webContents.send.mockClear();

    const withBrowser = { ...working, browserActivity: 'needs_you' };
    instance.notifyChatRunning(sender, 'chat-tab', true, withBrowser);

    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('internal-tab-view:chat-running', 'chat-tab', true, withBrowser);
  });

  it('finds the single Capture Studio host by descriptor and focuses its owner', () => {
    // risk: duplicate studios could split media ownership and agent RPC state
    const owner = ownerWindow(201);
    const instance = manager() as any;
    instance.activate(owner, 'capture-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { id: 'capture-tab', mode: 'capture-studio' });
    expect(instance.ownerForDescriptor((value: any) => value?.mode === 'capture-studio')).toBe(owner);
    expect(instance.ownerForDescriptor((value: any) => value?.mode === 'files')).toBeNull();
  });

  it('keeps the Capture Studio renderer and its RPC target host discoverable after tear-off', () => {
    // risk: a transfer must not restart live recording streams or strand RPC on the old window
    const source = ownerWindow(202);
    const target = ownerWindow(203);
    const instance = manager() as any;
    instance.activate(source, 'capture-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { id: 'capture-tab', mode: 'capture-studio' });
    expect(instance.tabs.get('capture-tab').view.options.webPreferences.backgroundThrottling).toBe(false);
    const renderer = instance.tabs.get('capture-tab').view.webContents;
    expect(instance.moveToWindow('capture-tab', target)).toBe(true);
    expect(instance.tabs.get('capture-tab').view.webContents).toBe(renderer);
    expect(instance.ownerForDescriptor((value: any) => value?.mode === 'capture-studio')).toBe(target);
  });

  it('disposes the Capture Studio host on tab close so its component cleanup can release capture', () => {
    // risk: closing the tab must release camera, screen, microphone and recording resources
    const owner = ownerWindow(204);
    const instance = manager() as any;
    instance.activate(owner, 'capture-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { id: 'capture-tab', mode: 'capture-studio' });
    const tab = instance.tabs.get('capture-tab');
    const disposed = vi.fn();
    instance.onHostDisposed(tab.view.webContents, disposed);
    instance.destroy(owner, 'capture-tab');
    expect(disposed).toHaveBeenCalledOnce();
    expect(tab.view.webContents.close).toHaveBeenCalledOnce();
    expect(instance.ownerForDescriptor((value: any) => value?.mode === 'capture-studio')).toBeNull();
  });

  it('creates lazily on activation and retains real bounds when hidden', () => {
    // risk: renderer resource use and tab visibility lifecycle
    const owner = ownerWindow(1);
    const instance = manager() as any;
    const bounds = { x: 10, y: 20, width: 600, height: 400 };
    expect(instance.tabs.size).toBe(0);
    instance.activate(owner, 'one', 'main', bounds);
    const tab = instance.tabs.get('one');
    expect(tab.view.setBackgroundColor).toHaveBeenCalledWith('#0d1117');
    expect(tab.view.webContents.loadURL).toHaveBeenCalledWith(expect.stringMatching(/^app:\/\/\.\/agent\.html\?tabHost=1&tabId=one&windowKey=main&startupId=/));
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    instance.markChromeReady(owner);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(tab.view);
    instance.setVisible(owner, 'one', false);
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(tab.view);
    instance.setBounds(owner, 'one', { ...bounds, width: 700 });
    instance.setVisible(owner, 'one', true);
    expect(tab.view.setBounds).toHaveBeenLastCalledWith({ ...bounds, width: 700 });
    expect(tab.view.webContents.focus).not.toHaveBeenCalled();
  });

  it('keeps activated views detached until chrome readiness and attaches them together on signal', () => {
    // risk: startup tab content must not cover the rail and tab strip before the shell paints
    const owner = ownerWindow(101);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 20, height: 20 });
    instance.activate(owner, 'two', 'main', { x: 20, y: 0, width: 20, height: 20 });
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    instance.markChromeReady(owner);
    expect(owner.contentView.addChildView.mock.calls.map(([view]: any[]) => view)).toEqual([
      instance.tabs.get('one').view, instance.tabs.get('two').view,
    ]);
  });

  it('does not reattach hidden, reloaded, or transferred views before their destination shell is ready', () => {
    // risk: restored, lazy-opened, or torn-off tab content must not bypass the startup cover
    const source = ownerWindow(103);
    const target = ownerWindow(104);
    const instance = manager() as any;
    instance.activate(source, 'one', 'main', { x: 0, y: 0, width: 20, height: 20 });
    const tab = instance.tabs.get('one');
    instance.setVisible(source, 'one', false);
    instance.setVisible(source, 'one', true);
    instance.reload(source, 'one');
    expect(instance.moveToWindow('one', target)).toBe(true);
    expect(source.contentView.addChildView).not.toHaveBeenCalled();
    expect(target.contentView.addChildView).not.toHaveBeenCalled();
    expect(tab.view.webContents.reload).toHaveBeenCalledOnce();
    instance.markChromeReady(target);
    expect(target.contentView.addChildView).toHaveBeenCalledOnce();
    expect(target.contentView.addChildView).toHaveBeenCalledWith(tab.view);
  });

  it('reveals tabs after the readiness safety timeout and logs the fallback', () => {
    // risk: a missed renderer readiness signal must not leave the window unusable
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const owner = ownerWindow(102);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 20, height: 20 });
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(owner.contentView.addChildView).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('startup readiness timed out after 5 minutes'));
    warn.mockRestore();
    vi.useRealTimers();
  });

  it('detaches native tab views at shutdown and prevents them from reattaching', () => {
    // risk: native tab pages can otherwise cover the shutdown overlay during app quit
    const owner = ownerWindow(12);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 20, height: 20 });
    const tab = instance.tabs.get('one');
    instance.markChromeReady(owner);
    owner.contentView.addChildView.mockClear();

    instance.beginShutdown();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(tab.view);
    instance.setVisible(owner, 'one', true);
    instance.reload(owner, 'one');
    instance.markChromeReady(owner);
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
  });

  it('reports native layout and tab switches without disposing the host', () => {
    // risk: switching tabs must hide a vault child without leaving it on top of the next tab
    const owner = ownerWindow(10);
    const instance = manager() as any;
    instance.activate(owner, 'vault-tab', 'main', { x: 0, y: 0, width: 20, height: 20 });
    instance.markChromeReady(owner);
    const host = instance.tabs.get('vault-tab').view;
    const sender = host.webContents;
    const disposed = vi.fn();
    expect(instance.hostViewForSender(sender)).toBe(host);
    expect(instance.onHostDisposed(sender, disposed)).toEqual(expect.any(Function));
    const layout = vi.fn();
    const stop = instance.observeHostLayout(sender, layout);
    expect(layout).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 20, height: 20 }, false);
    instance.setVisible(owner, 'vault-tab', false);
    expect(layout).toHaveBeenLastCalledWith(null, false);
    const moved = { x: 200, y: 60, width: 450, height: 340 };
    instance.setBounds(owner, 'vault-tab', moved);
    expect(layout).toHaveBeenLastCalledWith(null, false);
    expect(disposed).not.toHaveBeenCalled();
    instance.setVisible(owner, 'vault-tab', true);
    expect(layout).toHaveBeenLastCalledWith(moved, true);
    instance.beginShutdown();
    expect(layout).toHaveBeenLastCalledWith(null, false);
    stop();
    expect(disposed).not.toHaveBeenCalled();
    instance.destroy(owner, 'vault-tab');
    expect(disposed).toHaveBeenCalledOnce();
    expect(instance.hostViewForSender(sender)).toBeNull();
  });

  it('asks the owning shell to refresh its measured bounds after the tab-host page loads', () => {
    // risk: stale initial renderer geometry can leave a visible gap after shell layout settles
    const owner = ownerWindow(11);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 56, width: 800, height: 600 });
    instance.markChromeReady(owner);
    const tab = instance.tabs.get('one');

    tab.view.webContents.listeners['did-finish-load']();

    expect(owner.webContents.send).toHaveBeenCalledWith('internal-tab-view:loaded', 'one');
    instance.destroy(owner, 'one');
    owner.webContents.send.mockClear();
    tab.view.webContents.listeners['did-finish-load']();
    expect(owner.webContents.send).not.toHaveBeenCalled();
  });

  it('destroys only the closed tab view', () => {
    // risk: closing a tab must release its isolated Chromium renderer
    const owner = ownerWindow(2);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 10, height: 10 });
    instance.markChromeReady(owner);
    const view = instance.tabs.get('one').view;
    instance.destroy(owner, 'one');
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(view.webContents.close).toHaveBeenCalledOnce();
    expect(instance.tabs.has('one')).toBe(false);
  });

  it('destroys every internal tab host during final application shutdown', () => {
    // risk: lingering tab-host renderers can keep the process alive after quit
    const owner = ownerWindow(9);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 10, height: 10 });
    instance.activate(owner, 'two', 'main', { x: 0, y: 0, width: 10, height: 10 });
    const views = [...instance.tabs.values()].map((tab: any) => tab.view);
    instance.destroyAll();
    expect(instance.tabs.size).toBe(0);
    for (const view of views) expect(view.webContents.close).toHaveBeenCalledWith({ waitForBeforeUnload: false });
    expect(owner.contentView.removeChildView).toHaveBeenCalledTimes(2);
  });

  it('moves the existing view between windows without reloading it', () => {
    // risk: unsaved editor text and running tab work must survive tear-off
    const source = ownerWindow(3);
    const target = ownerWindow(4);
    const instance = manager() as any;
    instance.activate(source, 'one', 'main', { x: 1, y: 2, width: 30, height: 40 });
    instance.markChromeReady(source);
    instance.markChromeReady(target);
    const tab = instance.tabs.get('one');
    expect(instance.moveToWindow('one', target)).toBe(true);
    expect(source.contentView.removeChildView).toHaveBeenCalledWith(tab.view);
    expect(target.contentView.addChildView).toHaveBeenCalledWith(tab.view);
    expect(tab.view.webContents.loadURL).toHaveBeenCalledOnce();
    expect(tab.owner).toBe(target);
  });

  it('keeps a released view alive until transfer finishes', () => {
    // risk: a close notification from the source renderer must not destroy a tab mid-tear-off
    const owner = ownerWindow(6);
    const instance = manager() as any;
    instance.activate(owner, 'moving', 'main', { x: 0, y: 0, width: 20, height: 20 });
    const tab = instance.tabs.get('moving');
    instance.markTransferring('moving', true);
    instance.destroy(owner, 'moving');
    expect(tab.view.webContents.close).not.toHaveBeenCalled();
    expect(instance.tabs.has('moving')).toBe(true);
    instance.markTransferring('moving', false);
    instance.destroy(owner, 'moving');
    expect(tab.view.webContents.close).toHaveBeenCalledOnce();
  });

  it('isolates a renderer crash to its tab and exposes reload', () => {
    // risk: one tab crash must not blank or terminate the agent shell
    const owner = ownerWindow(5);
    const instance = manager() as any;
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 20, height: 20 });
    instance.markChromeReady(owner);
    const tab = instance.tabs.get('one');
    tab.view.webContents.listeners['render-process-gone']();
    expect(owner.webContents.send).toHaveBeenCalledWith('internal-tab-view:crashed', 'one');
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(tab.view);
    instance.activate(owner, 'one', 'main', { x: 0, y: 0, width: 20, height: 20 });
    expect(owner.contentView.addChildView).toHaveBeenCalledOnce();
    instance.reload(owner, 'one');
    expect(owner.contentView.addChildView).toHaveBeenCalledTimes(2);
    expect(tab.view.webContents.reload).toHaveBeenCalledOnce();
  });

  it('opens verified reports and agent Try chats in the owning shell', () => {
    const owner = ownerWindow(12);
    const other = ownerWindow(13);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 20, height: 20 };
    instance.activate(owner, 'chat', 'main', bounds);
    instance.activate(other, 'studio', 'other', bounds);
    const chat = instance.tabs.get('chat').view.webContents;
    const studio = instance.tabs.get('studio').view.webContents;
    const report = { mode: 'paper', documentFile: { fileId: 'audit', path: 'Projects/audit.md', collectionId: 'files' } };
    const review = { mode: 'chat', title: 'Reviewer · Chat', initialAgentId: 'reviewer' };
    instance.openWorkspaceTab(chat, report);
    instance.openWorkspaceTab(studio, review);
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('internal-tab-view:open-workspace-tab', report);
    expect(other.webContents.send).toHaveBeenCalledExactlyOnceWith('internal-tab-view:open-workspace-tab', review);
    expect(() => instance.openWorkspaceTab(owner.webContents, report)).toThrow('Invalid workspace tab request');
    expect(() => instance.openWorkspaceTab(chat, { mode: 'browser', url: 'file:///private/report.md' })).toThrow('Invalid workspace tab request');
  });

  // risk: the owner gets the wrong action, loses the requested version, or accepts an invalid reference.
  it.each(['detail', 'versions', 'share-review'])('forwards a hosted Files %s request only to its owner', section => {
    const owner = ownerWindow(12);
    const other = ownerWindow(13);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 20, height: 20 };
    instance.activate(owner, 'chat', 'main', bounds);
    instance.activate(other, 'other-chat', 'other', bounds);
    const chat = instance.tabs.get('chat').view.webContents;
    const request = { mode: 'files', title: 'Files', filesNavigation: { fileId: 'fixture-file', path: 'Fixtures/note.pdf', section, versionId: 'fixture-v1' } };
    instance.openWorkspaceTab(chat, request);
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('internal-tab-view:open-workspace-tab', {
      ...request, filesNavigation: { ...request.filesNavigation, collectionId: undefined },
    });
    expect(other.webContents.send).not.toHaveBeenCalled();
    expect(() => instance.openWorkspaceTab(chat, { ...request, filesNavigation: { ...request.filesNavigation, section: 'publish' } })).toThrow('Invalid Files reference');
    expect(() => instance.openWorkspaceTab(chat, { ...request, filesNavigation: { ...request.filesNavigation, versionId: '../wrong' } })).toThrow('Invalid Files reference');
    expect(owner.webContents.send).toHaveBeenCalledOnce();
  });

  it('keeps hosted chat activity with its current owner and clears it on renderer loss', () => {
    const owner = ownerWindow(14);
    const other = ownerWindow(15);
    const instance = manager() as any;
    instance.activate(owner, 'chat', 'main', { x: 0, y: 0, width: 20, height: 20 });
    const chat = instance.tabs.get('chat').view.webContents;
    instance.notifyChatRunning(owner.webContents, 'chat', true);
    expect(owner.webContents.send).not.toHaveBeenCalled();
    instance.notifyChatRunning(chat, 'chat', true);
    instance.notifyChatRunning(chat, 'chat', true);
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('internal-tab-view:chat-running', 'chat', true, expect.objectContaining({ state: 'working' }));
    instance.moveToWindow('chat', other);
    expect(owner.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:chat-running', 'chat', false, expect.objectContaining({ state: 'idle' }));
    expect(other.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:chat-running', 'chat', true, expect.objectContaining({ state: 'working' }));
    chat.listeners['render-process-gone']();
    expect(other.webContents.send).toHaveBeenCalledWith('internal-tab-view:chat-running', 'chat', false, expect.objectContaining({ state: 'idle' }));
  });

  it('hands a tab its descriptor only through its own renderer', () => {
    // risk: a new tab host boots before the tab list is saved and must still learn its tab
    const owner = ownerWindow(6);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 20, height: 20 };
    instance.activate(owner, 'one', 'main', bounds, { id: 'one', mode: 'chat' });
    instance.activate(owner, 'two', 'main', bounds, { id: 'two', mode: 'files' });
    const one = instance.tabs.get('one').view.webContents;
    expect(instance.descriptorFor(one, 'one')).toEqual({ id: 'one', mode: 'chat' });
    expect(instance.descriptorFor(one, 'two')).toBeNull();
    expect(instance.descriptorFor(owner.webContents, 'one')).toBeNull();
    instance.notifyTabUpdate(one, 'one', { id: 'one', mode: 'paper' });
    expect(instance.descriptorFor(one, 'one')).toEqual({ id: 'one', mode: 'paper' });
  });

  it('reloads the tab shown in the window for Cmd+R, preferring the focused one', () => {
    // risk: Cmd+R must refresh the chat the user sees, never a hidden tab or another window's tab.
    const owner = ownerWindow(301);
    const other = ownerWindow(302);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 20, height: 20 };
    instance.activate(owner, 'hidden', 'main', bounds);
    instance.activate(owner, 'shown', 'main', bounds);
    instance.activate(owner, 'focused', 'main', bounds);
    instance.activate(other, 'elsewhere', 'other', bounds);
    instance.setVisible(owner, 'hidden', false);
    const tab = (id: string) => instance.tabs.get(id).view.webContents;

    tab('focused').isFocused.mockReturnValue(true);
    expect(instance.reloadVisibleTab(owner, false)).toBe(true);
    expect(tab('focused').reload).toHaveBeenCalledOnce();
    expect(tab('shown').reload).not.toHaveBeenCalled();

    tab('focused').isFocused.mockReturnValue(false);
    instance.setVisible(owner, 'focused', false);
    expect(instance.reloadVisibleTab(owner, true)).toBe(true);
    expect(tab('shown').reloadIgnoringCache).toHaveBeenCalledOnce();
    expect(tab('shown').reload).not.toHaveBeenCalled();
    expect(tab('hidden').reload).not.toHaveBeenCalled();
    expect(tab('hidden').reloadIgnoringCache).not.toHaveBeenCalled();
    expect(tab('elsewhere').reload).not.toHaveBeenCalled();

    instance.setVisible(owner, 'shown', false);
    expect(instance.reloadVisibleTab(owner, false)).toBe(false);
  });

  it.each([false, true])('recovers a selected crashed tab through reload (force: %s)', force => {
    // risk: a crashed selected tab must not fall back to reloading the shell; force reload must still bypass cache.
    const owner = ownerWindow(303);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 20, height: 20 };

    instance.activate(owner, 'crashed-selected', 'main', bounds, { mode: 'files' });
    const tab = instance.tabs.get('crashed-selected');

    tab.view.webContents.listeners['render-process-gone']();

    expect(tab.visible).toBe(false);
    expect(tab.crashed).toBe(true);
    expect(instance.reloadVisibleTab(owner, force)).toBe(true);
    expect(tab.crashed).toBe(false);
    expect(tab.visible).toBe(true);

    if (force) {
      expect(tab.view.webContents.reloadIgnoringCache).toHaveBeenCalledOnce();
      expect(tab.view.webContents.reload).not.toHaveBeenCalled();
    } else {
      expect(tab.view.webContents.reload).toHaveBeenCalledOnce();
      expect(tab.view.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
    }
  });
});

// Story: Jonathon can hide a chat for 10 minutes without losing a typed draft, while an empty idle chat still releases
// Asked: 2026-12-10 · Source: wake-load epic W3 and review brief F2
// Catches: process-per-tab release destroying a draft or treating ordinary IPC activity as an empty idle page
it('refuses hidden-tab release for a draft or IPC activity but allows a truly idle empty draft', () => {
  const owner = ownerWindow(900);
  const instance = manager() as any;
  instance.activate(owner, 'draft-chat', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'chat' });
  const tab = instance.tabs.get('draft-chat');
  tab.view.webContents.isLoading = () => false;
  instance.setVisible(owner, 'draft-chat', false);
  instance.selectedTabIds.delete(owner.id);

  tab.draftDirty = true;
  expect(instance.canReleaseHiddenTab('draft-chat')).toBe(false);
  tab.draftDirty = false;
  tab.activity = { state: 'working', detail: 'IPC request' };
  expect(instance.canReleaseHiddenTab('draft-chat')).toBe(false);
  tab.activity = { state: 'idle', detail: 'nothing running or scheduled' };
  expect(instance.canReleaseHiddenTab('draft-chat')).toBe(true);
});

it('forwards owner-initiated tab renames to live hosted views, updates released descriptors, and enforces owner trust + grapheme clamping', () => {
  const owner = ownerWindow(901);
  const intruder = ownerWindow(902);
  const instance = manager() as any;

  instance.activate(owner, 'chat-rename-1', 'main', { x: 0, y: 0, width: 400, height: 300 }, { id: 'chat-rename-1', mode: 'chat', title: 'Old' });
  const tab = instance.tabs.get('chat-rename-1');

  // Another window cannot rename this owner's hosted tab.
  expect(instance.renameTab(intruder, 'chat-rename-1', 'Hijacked')).toBeNull();
  expect(tab.view.webContents.send).not.toHaveBeenCalledWith('internal-tab-view:rename', expect.anything(), expect.anything());

  // Empty/whitespace title is rejected cleanly.
  expect(instance.renameTab(owner, 'chat-rename-1', '   \t\n ')).toBeNull();

  // Valid rename with >200 ZWJ emoji clamps by grapheme cluster, forwards IPC to host view, and updates cached descriptor.
  const flag = '🇺🇸';
  const result = instance.renameTab(owner, 'chat-rename-1', flag.repeat(205));

  expect(result).toEqual({ delivered: true, sanitized: flag.repeat(200), isChat: true });
  expect(tab.view.webContents.send).toHaveBeenCalledWith('internal-tab-view:rename', 'chat-rename-1', flag.repeat(200));
  expect(tab.descriptor).toMatchObject({ id: 'chat-rename-1', mode: 'chat', customTitle: flag.repeat(200) });

  // Released / unmounted hidden tab without a known thread/conversation ID updates its descriptor
  // and returns historyIds containing tabId so tab-keyed ConversationHistoryModel rows stay in sync.
  tab.view = undefined;
  const releasedWithoutId = instance.renameTab(owner, 'chat-rename-1', 'Renamed While Released');

  expect(releasedWithoutId).toEqual({
    delivered:  false,
    sanitized:  'Renamed While Released',
    isChat:     true,
    historyIds: ['chat-rename-1'],
  });
  expect(tab.descriptor).toMatchObject({ customTitle: 'Renamed While Released' });

  // Passing an explicit valid conversationId persists against both tabId and that real thread ID.
  const releasedWithExplicitId = instance.renameTab(owner, 'chat-rename-1', 'With Explicit Thread', 'thread-real-123');

  expect(releasedWithExplicitId).toEqual({
    delivered:      false,
    sanitized:      'With Explicit Thread',
    isChat:         true,
    conversationId: 'thread-real-123',
    historyIds:     ['chat-rename-1', 'thread-real-123'],
  });

  // Invalid explicit conversationId values (empty, >128 chars, non-string) are ignored and fall back to descriptor threadId/conversationId.
  tab.descriptor = { id: 'chat-rename-1', mode: 'chat', agentChat: { threadId: 'thread-from-descriptor' } };
  expect(instance.renameTab(owner, 'chat-rename-1', 'With Fallback', '   ')).toEqual({
    delivered:      false,
    sanitized:      'With Fallback',
    isChat:         true,
    conversationId: 'thread-from-descriptor',
    historyIds:     ['chat-rename-1', 'thread-from-descriptor'],
  });
  expect(instance.renameTab(owner, 'chat-rename-1', 'Oversized Id', 'x'.repeat(129))).toEqual({
    delivered:      false,
    sanitized:      'Oversized Id',
    isChat:         true,
    conversationId: 'thread-from-descriptor',
    historyIds:     ['chat-rename-1', 'thread-from-descriptor'],
  });

  // Distinct conversationId equal to tabId is deduplicated in historyIds.
  expect(instance.renameTab(owner, 'chat-rename-1', 'Same Id', 'chat-rename-1')).toEqual({
    delivered:      false,
    sanitized:      'Same Id',
    isChat:         true,
    conversationId: 'chat-rename-1',
    historyIds:     ['chat-rename-1'],
  });

  // Unopened tab (not in tabs map): always includes tabId in historyIds, plus explicit valid conversationId when distinct.
  expect(instance.renameTab(owner, 'unopened-tab-1', 'Unopened No Id')).toEqual({
    delivered:  false,
    sanitized:  'Unopened No Id',
    isChat:     true,
    historyIds: ['unopened-tab-1'],
  });
  expect(instance.renameTab(owner, 'unopened-tab-1', 'Unopened With Id', 'thread-unopened-99')).toEqual({
    delivered:      false,
    sanitized:      'Unopened With Id',
    isChat:         true,
    conversationId: 'thread-unopened-99',
    historyIds:     ['unopened-tab-1', 'thread-unopened-99'],
  });
});
