// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default: { session: { fromPartition: () => ({}) }, app: { isPackaged: false } },
  app: { isPackaged: false },
  WebContentsView: class {
    constructor(public options: any) {}
    webContents = {
      loadURL: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      invalidate: vi.fn(),
      setBackgroundThrottling: vi.fn(),
      on: vi.fn((event: string, listener: (...args: any[]) => void) => { (this as any).webContents.listeners[event] = listener; }),
      listeners: {} as Record<string, (...args: any[]) => void>,
      once: vi.fn((event: string, listener: (...args: any[]) => void) => { (this as any).webContents.listeners[event] = listener; }),
      removeListener: vi.fn(),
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

  // Story: Jonathon sees a newly opened chat immediately when its detached renderer is attached so that he does not have to reload the tab
  // Asked: 2026-12-14 · Source: chat-tab opening regression brief
  // Catches: a chat renderer that finishes loading while detached is attached without a post-bounds repaint and visibility signal
  it('a chat view that finished loading while detached is repainted and told it is visible once attached', () => {
    const owner = ownerWindow(109);
    const instance = manager() as any;
    const bounds = { x: 8, y: 12, width: 640, height: 480 };
    instance.activate(owner, 'detached-chat', 'main', bounds, { mode: 'chat' });
    const view = instance.tabs.get('detached-chat').view;

    view.webContents.listeners['did-finish-load']();
    instance.markChromeReady(owner);

    expect(owner.contentView.addChildView).toHaveBeenCalledWith(view);
    expect(view.setBounds).toHaveBeenCalledWith(bounds);
    expect(view.webContents.invalidate).toHaveBeenCalledOnce();
    const attachedAt = owner.contentView.addChildView.mock.invocationCallOrder[0];
    const boundedAt = view.setBounds.mock.invocationCallOrder[0];
    const paintedAt = view.webContents.invalidate.mock.invocationCallOrder[0];
    const visibleAfterPaint = view.webContents.send.mock.calls
      .map((call: any[], index: number) => ({ call, order: view.webContents.send.mock.invocationCallOrder[index] }))
      .filter(({ call, order }: any) => call[0] === 'internal-tab-view:visibility' && call[1] === true && order > paintedAt);
    // Electron 40 (electron#52844): a chat view gets real bounds before it enters the window.
    expect(boundedAt).toBeLessThan(attachedAt);
    expect(attachedAt).toBeLessThan(paintedAt);
    expect(visibleAfterPaint).toHaveLength(1);
  });

  // Story: Jonathon sees a newly opened chat immediately when its renderer finishes after attachment so that he does not have to reload the tab
  // Asked: 2026-12-14 · Source: chat-tab opening regression brief
  // Catches: an attached chat renderer finishing its load without a fresh repaint and visibility signal
  it('a chat view attached before it finished loading is repainted when the load completes', () => {
    const owner = ownerWindow(110);
    const instance = manager() as any;
    const bounds = { x: 4, y: 6, width: 720, height: 520 };
    instance.markChromeReady(owner);
    instance.activate(owner, 'attached-chat', 'main', bounds, { mode: 'chat' });
    const view = instance.tabs.get('attached-chat').view;
    const attachedAt = owner.contentView.addChildView.mock.invocationCallOrder[0];
    const boundedAt = view.setBounds.mock.invocationCallOrder[0];

    view.webContents.listeners['did-finish-load']();

    const postLoadVisibleCalls = view.webContents.send.mock.calls
      .map((call: any[], index: number) => ({ call, order: view.webContents.send.mock.invocationCallOrder[index] }))
      .filter(({ call, order }: any) => call[0] === 'internal-tab-view:visibility' && call[1] === true && order > attachedAt);
    // Electron 40 (electron#52844): a chat view gets real bounds before it enters the window.
    expect(boundedAt).toBeLessThan(attachedAt);
    expect(postLoadVisibleCalls).toHaveLength(1);
    expect(view.webContents.invalidate).toHaveBeenCalledOnce();
    expect(view.webContents.invalidate.mock.invocationCallOrder[0]).toBeGreaterThan(attachedAt);
  });

  // Story: Jonathon can return to a loaded chat after it renders an HTML message or artifact so that the tab paints without a reload
  // Asked: 2026-12-14 · Source: PR #3825 regression brief
  // Catches: an iframe navigation incorrectly clearing the loaded state, preventing the reattached chat from being repainted and told it is visible
  it('a loaded chat view is told it is visible again after an iframe navigation, hide and re-show', () => {
    const owner = ownerWindow(111);
    const instance = manager() as any;
    const bounds = { x: 6, y: 10, width: 680, height: 500 };
    instance.markChromeReady(owner);
    instance.activate(owner, 'iframe-chat', 'main', bounds, { mode: 'chat' });
    const view = instance.tabs.get('iframe-chat').view;

    view.webContents.listeners['did-finish-load']();
    view.webContents.listeners['did-start-navigation']({}, 'app://./artifact.html', false, false);
    instance.setVisible(owner, 'iframe-chat', false);
    view.webContents.send.mockClear();
    instance.setVisible(owner, 'iframe-chat', true);

    expect(view.webContents.send).toHaveBeenCalledWith('internal-tab-view:visibility', true);
    expect(view.webContents.invalidate).toHaveBeenCalledTimes(2);
    const reattachedBoundsAt = view.setBounds.mock.invocationCallOrder.at(-1)!;
    expect(view.webContents.invalidate.mock.invocationCallOrder.at(-1)).toBeGreaterThan(reattachedBoundsAt);

    view.webContents.listeners['did-start-navigation']({}, 'app://./next-chat.html', false, true);
    instance.setVisible(owner, 'iframe-chat', false);
    instance.setVisible(owner, 'iframe-chat', true);
    expect(view.webContents.invalidate).toHaveBeenCalledTimes(2);

    view.webContents.listeners['did-finish-load']();
    expect(view.webContents.invalidate).toHaveBeenCalledTimes(3);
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

  // Story: Back to Files from an isolated Paper tab forwards validated folder navigation to the owning shell while rejecting traversal paths
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8)
  // Catches: section: files folder navigation being blocked by IPC validation, leaking to another window, or accepting traversal/control-char paths
  it('forwards validated section: files folder navigation from an isolated Paper tab only to its owner and rejects invalid paths', () => {
    const owner = ownerWindow(915);
    const other = ownerWindow(916);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    instance.activate(owner, 'paper-nav', 'main', bounds, { mode: 'paper' });
    instance.activate(other, 'paper-other', 'other', bounds, { mode: 'paper' });
    const paperWc = instance.tabs.get('paper-nav').view.webContents;

    instance.openWorkspaceTab(paperWc, {
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: 'Reports/Sub', section: 'files', collectionId: 'col_1' },
    });
    instance.openWorkspaceTab(paperWc, {
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: '', section: 'files' },
    });

    expect(owner.webContents.send).toHaveBeenNthCalledWith(1, 'internal-tab-view:open-workspace-tab', {
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: 'Reports/Sub', section: 'files', collectionId: 'col_1' },
    });
    expect(owner.webContents.send).toHaveBeenNthCalledWith(2, 'internal-tab-view:open-workspace-tab', {
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: '', section: 'files' },
    });
    expect(other.webContents.send).not.toHaveBeenCalled();

    expect(() => instance.openWorkspaceTab(paperWc, {
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: '../etc', section: 'files' },
    })).toThrow('Invalid Files reference');
    expect(() => instance.openWorkspaceTab(paperWc, {
      mode:            'files',
      title:           'File Manager',
      filesNavigation: { path: 'Reports', section: 'files', versionId: 'v1' },
    })).toThrow('Invalid Files reference');
    expect(owner.webContents.send).toHaveBeenCalledTimes(2);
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

it('reports isHiddenHost true for hidden, crashed, releasing, or transferring tab hosts and false for visible or unknown senders', () => {
  // risk: focus-guard reclaim — a hidden/crashed/releasing/transferring InternalTabView must never steal focus back from the active tab.
  const owner = ownerWindow(901);
  const instance = manager() as any;
  instance.activate(owner, 'chat-tab', 'main', { x: 0, y: 0, width: 20, height: 20 }, { mode: 'chat' });
  const tab = instance.tabs.get('chat-tab');
  const sender = tab.view.webContents;
  const unregistered = { isDestroyed: () => false } as unknown as Electron.WebContents;

  expect(instance.isHiddenHost(sender)).toBe(false);
  expect(instance.isHiddenHost(unregistered)).toBe(false);

  instance.setVisible(owner, 'chat-tab', false);
  expect(instance.isHiddenHost(sender)).toBe(true);

  instance.setVisible(owner, 'chat-tab', true);
  expect(instance.isHiddenHost(sender)).toBe(false);

  tab.crashed = true;
  expect(instance.isHiddenHost(sender)).toBe(true);
  tab.crashed = false;

  tab.releasing = true;
  expect(instance.isHiddenHost(sender)).toBe(true);
  tab.releasing = false;

  instance.markTransferring('chat-tab', true);
  expect(instance.isHiddenHost(sender)).toBe(true);
  instance.markTransferring('chat-tab', false);
  expect(instance.isHiddenHost(sender)).toBe(false);
});

it('detects another focused visible InternalTabView in the same owner window via hasOtherFocusedVisibleHost', () => {
  // risk: focus-guard reclaim — an unfocused tab must not steal keyboard focus from another visible focused InternalTabView in the same window.
  const owner = ownerWindow(902);
  const otherOwner = ownerWindow(903);
  const instance = manager() as any;
  const bounds = { x: 0, y: 0, width: 20, height: 20 };

  instance.activate(owner, 'tab-a', 'main', bounds, { mode: 'chat' });
  instance.activate(owner, 'tab-b', 'main', bounds, { mode: 'chat' });
  instance.activate(otherOwner, 'tab-other-win', 'other', bounds, { mode: 'chat' });

  const tabA = instance.tabs.get('tab-a');
  const tabB = instance.tabs.get('tab-b');
  const tabOtherWin = instance.tabs.get('tab-other-win');

  // Focused tab in another window does not block owner.
  tabOtherWin.view.webContents.isFocused.mockReturnValue(true);
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(false);

  // Focusing sender itself does not count as "other".
  tabA.view.webContents.isFocused.mockReturnValue(true);
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(false);
  tabA.view.webContents.isFocused.mockReturnValue(false);

  // Focusing another visible host in the same owner returns true.
  tabB.view.webContents.isFocused.mockReturnValue(true);
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(true);

  // Hidden, transferring, crashed, or releasing peers are excluded.
  instance.markTransferring('tab-b', true);
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(false);
  instance.markTransferring('tab-b', false);

  instance.setVisible(owner, 'tab-b', false);
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(false);
  instance.setVisible(owner, 'tab-b', true);

  tabB.crashed = true;
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(false);
  tabB.crashed = false;

  tabB.releasing = true;
  expect(instance.hasOtherFocusedVisibleHost(tabA.view.webContents, owner)).toBe(false);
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

// ── Chat tabs never go black (epic #3974) ─────────────────────────────────────────────
// Electron 40 lacks electron#52844: setBackgroundThrottling() on a hidden/detached view, or a
// view entering the window at 0x0, leaves macOS showing only the view's background colour.

/** A window whose contentView keeps a real child stack, recording each view's state as it is added. */
const stackingOwner = (id: number) => {
  const children: any[] = [];
  const additions: { view: any; bounds: any; visible: unknown }[] = [];
  const owner = {
    id,
    isDestroyed: () => false,
    once: vi.fn(),
    webContents: { send: vi.fn() },
    contentView: {
      children,
      addChildView: vi.fn((view: any) => {
        additions.push({ view, bounds: view.setBounds.mock.calls.at(-1)?.[0], visible: view.setVisible.mock.calls.at(-1)?.[0] });
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
        children.push(view);
      }),
      removeChildView: vi.fn((view: any) => {
        const index = children.indexOf(view);
        if (index >= 0) children.splice(index, 1);
      }),
    },
  };
  return { owner, children, additions };
};
const CHAT = { mode: 'chat' };
const throttleCalls = (views: any[]) => views.flatMap(view => view.webContents.setBackgroundThrottling.mock.calls);
const nudgeHeights = (view: any) => view.setBounds.mock.calls.map(([bounds]: any[]) => bounds.height);
/** Drive a hidden chat tab through process release up to its webContents being destroyed. */
const releaseHidden = (instance: any, tabId: string) => {
  const view = instance.tabs.get(tabId).view;
  view.webContents.isLoading = () => false;
  instance.selectedTabIds.delete(instance.tabs.get(tabId).owner.id);
  instance.releaseHiddenTab(tabId);
  return {
    view,
    destroy: () => {
      view.webContents.isDestroyed = () => true;
      view.webContents.listeners.destroyed();
    },
  };
};

describe('InternalTabViewManager · chat tabs never go black', () => {
  // Story S1: Jonathon opens a brand-new chat in a booted app and sees the chat, never black
  // Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
  // Catches: a chat view added to the window at 0x0 or hidden, or without a post-load surface nudge
  it('S1: a new chat tab in a booted window is sized and visible before it is added, then nudged after load', () => {
    // risk: business logic — the macOS compositor keeps a stale black surface
    vi.useFakeTimers();
    try {
      const { owner, children, additions } = stackingOwner(301);
      const instance = manager() as any;
      const bounds = { x: 72, y: 40, width: 900, height: 640 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'new-chat', 'main', bounds, CHAT);
      const view = instance.tabs.get('new-chat').view;

      expect(additions).toEqual([{ view, bounds, visible: true }]);
      expect(view.setBounds.mock.invocationCallOrder[0]).toBeLessThan(owner.contentView.addChildView.mock.invocationCallOrder[0]);
      expect(children.at(-1)).toBe(view);
      expect(view.setBackgroundColor).toHaveBeenCalledWith('#0a0e14');

      view.webContents.listeners['did-finish-load']();
      view.setBounds.mockClear();
      vi.advanceTimersByTime(16);
      expect(view.setBounds).toHaveBeenLastCalledWith({ ...bounds, height: 639 });
      vi.advanceTimersByTime(16);
      expect(view.setBounds).toHaveBeenLastCalledWith(bounds);
      expect(view.setBounds).toHaveBeenCalledTimes(2);
      expect(throttleCalls([view])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S1: the renderer's first real chat frame gets a second surface nudge
  // Asked: 2026-12-15 4:11 PM PT · Source: chat + review fixes (#3980)
  // Catches: a stale surface after the Vue app paints (did-finish-load precedes it) staying black
  it('S1: firstChatPaint nudges a presented chat view again but never a hidden one', () => {
    // risk: business logic — stale surface after first chat paint
    vi.useFakeTimers();
    try {
      const { owner } = stackingOwner(302);
      const instance = manager() as any;
      const bounds = { x: 0, y: 40, width: 800, height: 600 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'paint-chat', 'main', bounds, CHAT);
      const view = instance.tabs.get('paint-chat').view;
      view.webContents.listeners['did-finish-load']();
      vi.advanceTimersByTime(100);
      view.setBounds.mockClear();

      instance.recordOpenTiming(view.webContents, 'paint-chat', 'firstChatPaint', Date.now());
      vi.advanceTimersByTime(32);
      expect(nudgeHeights(view)).toEqual([599, 600]);

      instance.setVisible(owner, 'paint-chat', false);
      view.setBounds.mockClear();
      instance.recordOpenTiming(view.webContents, 'paint-chat', 'firstChatPaint', Date.now());
      vi.advanceTimersByTime(100);
      expect(view.setBounds).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S1/S3: a nudge in flight is abandoned when the tab stops being the presented view
  // Catches: a hidden or released view being resized (and re-shown) by a stale nudge
  it('S1: a surface nudge is abandoned when the tab is hidden or released mid-nudge', () => {
    // risk: business logic — stale nudge touching a hidden/released view
    vi.useFakeTimers();
    try {
      const { owner } = stackingOwner(303);
      const instance = manager() as any;
      const bounds = { x: 0, y: 40, width: 700, height: 500 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'mid', 'main', bounds, CHAT);
      const view = instance.tabs.get('mid').view;

      // Hidden before the shrink step.
      view.webContents.listeners['did-finish-load']();
      instance.setVisible(owner, 'mid', false);
      view.setBounds.mockClear();
      vi.advanceTimersByTime(100);
      expect(view.setBounds).not.toHaveBeenCalled();

      // Hidden between the shrink and the restore.
      view.setBounds.mockClear();
      instance.setVisible(owner, 'mid', true);
      vi.advanceTimersByTime(16);
      expect(nudgeHeights(view)).toEqual([500, 499]); // attach, then the shrink step
      instance.setVisible(owner, 'mid', false);
      vi.advanceTimersByTime(100);
      expect(nudgeHeights(view)).toEqual([500, 499]); // restore abandoned

      // Released (process-per-tab sleep) with a nudge pending.
      instance.setVisible(owner, 'mid', true);
      instance.setVisible(owner, 'mid', false);
      view.setBounds.mockClear();
      releaseHidden(instance, 'mid');
      vi.advanceTimersByTime(100);
      expect(view.setBounds).not.toHaveBeenCalled();
      expect(throttleCalls([view])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S5: the on-screen probe's black verdict can self-heal a presented chat view
  // Catches: recoverPresentation nudging a view that is not the loaded, visible, attached chat
  it('S1/S5: recoverPresentation nudges only a loaded, visible, attached chat view', () => {
    // risk: business logic — recovery must never resize hidden, loading or non-chat views
    vi.useFakeTimers();
    try {
      const { owner } = stackingOwner(304);
      const instance = manager() as any;
      const bounds = { x: 0, y: 40, width: 640, height: 480 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'heal', 'main', bounds, CHAT);
      instance.activate(owner, 'files', 'main', bounds, { mode: 'files' });
      const view = instance.tabs.get('heal').view;

      expect(instance.recoverPresentation('heal')).toBe(false); // not loaded yet
      view.webContents.listeners['did-finish-load']();
      vi.advanceTimersByTime(100);
      view.setBounds.mockClear();
      view.webContents.invalidate.mockClear();

      expect(instance.recoverPresentation('heal')).toBe(true);
      expect(view.webContents.invalidate).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(32);
      expect(nudgeHeights(view)).toEqual([479, 480]);

      expect(instance.recoverPresentation('files')).toBe(false);
      expect(instance.recoverPresentation('missing')).toBe(false);
      instance.setVisible(owner, 'heal', false);
      expect(instance.recoverPresentation('heal')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S2: Jonathon clicks a chat that fell asleep and sees its transcript, never black
  // Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
  // Catches: a recreated chat view attached at 0x0/hidden, without a nudge, or throttled while hidden
  it('S2: a slept chat tab is recreated with bounds and visibility before addChildView and nudged after load', () => {
    // risk: business logic — woken tab shows black
    vi.useFakeTimers();
    try {
      const { owner, children, additions } = stackingOwner(305);
      const instance = manager() as any;
      const bounds = { x: 72, y: 40, width: 1000, height: 700 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'sleepy', 'main', bounds, CHAT);
      const original = instance.tabs.get('sleepy').view;
      original.webContents.listeners['did-finish-load']();
      instance.setVisible(owner, 'sleepy', false);

      const release = releaseHidden(instance, 'sleepy');
      expect(original.setVisible).toHaveBeenLastCalledWith(false);
      expect(children).not.toContain(original);
      release.destroy();
      expect(instance.tabs.get('sleepy').view).toBeUndefined();

      additions.length = 0;
      instance.setVisible(owner, 'sleepy', true);
      const recreated = instance.tabs.get('sleepy').view;
      expect(recreated).not.toBe(original);
      expect(additions).toEqual([{ view: recreated, bounds, visible: true }]);
      expect(children.at(-1)).toBe(recreated);
      expect(instance.tabOpenTelemetry.opens.get('sleepy')?.reason).toBe('recreate');

      recreated.webContents.listeners['did-finish-load']();
      recreated.setBounds.mockClear();
      vi.advanceTimersByTime(32);
      expect(nudgeHeights(recreated)).toEqual([699, 700]);
      expect(throttleCalls([original, recreated])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S2: a tab clicked while its release is still finishing is recreated and timed
  // Catches: the woken tab staying detached, or its open never being recorded (#3980)
  it('S2: a chat tab woken while its release finishes gets a recreate record and attaches when the old renderer is gone', () => {
    // risk: business logic — woken tab never attached / never verified
    vi.useFakeTimers();
    try {
      const { owner, children, additions } = stackingOwner(306);
      const instance = manager() as any;
      const bounds = { x: 0, y: 40, width: 820, height: 610 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'racing', 'main', bounds, CHAT);
      instance.tabs.get('racing').view.webContents.listeners['did-finish-load']();
      instance.setVisible(owner, 'racing', false);
      const release = releaseHidden(instance, 'racing');

      additions.length = 0;
      instance.setVisible(owner, 'racing', true);
      expect(instance.tabOpenTelemetry.opens.get('racing')?.reason).toBe('recreate');
      expect(additions).toEqual([]);

      release.destroy();
      const recreated = instance.tabs.get('racing').view;
      expect(recreated).not.toBe(release.view);
      expect(additions).toEqual([{ view: recreated, bounds, visible: true }]);
      expect(children).toEqual([recreated]);
      expect(throttleCalls([release.view, recreated])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S2: re-showing an awake (not released) chat keeps its renderer and transcript
  // Catches: an awake tab being reloaded or recreated on re-show
  it('S2: an awake hidden chat tab is re-shown with the same view, no reload, and a fresh nudge', () => {
    // risk: data accuracy — transcript/draft lost by an unnecessary reload
    vi.useFakeTimers();
    try {
      const { owner, children, additions } = stackingOwner(307);
      const instance = manager() as any;
      const bounds = { x: 0, y: 40, width: 760, height: 520 };
      instance.markChromeReady(owner);
      instance.activate(owner, 'awake', 'main', bounds, CHAT);
      const view = instance.tabs.get('awake').view;
      view.webContents.listeners['did-finish-load']();
      vi.advanceTimersByTime(16_000); // the first open's record closes (timeout) before the reshow
      instance.setVisible(owner, 'awake', false);
      additions.length = 0;

      instance.setVisible(owner, 'awake', true);
      expect(instance.tabs.get('awake').view).toBe(view);
      expect(view.webContents.loadURL).toHaveBeenCalledOnce();
      expect(view.webContents.reload).not.toHaveBeenCalled();
      expect(view.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
      expect(additions).toEqual([{ view, bounds, visible: true }]);
      expect(children.at(-1)).toBe(view);
      view.setBounds.mockClear();
      vi.advanceTimersByTime(32);
      expect(nudgeHeights(view)).toEqual([519, 520]);
      expect(instance.tabOpenTelemetry.opens.get('awake')?.reason).toBe('reshow');
      expect(throttleCalls([view])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S3: 5 tabs opened quickly and rapid switching between slept and awake tabs, none black
  // Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
  // Catches: any chat view added at 0x0/hidden, the shown tab not on top, or throttling toggled on a hidden view
  it('S3: five quick chat tabs plus rapid slept/awake switching end with the shown tab attached, on top and sized', () => {
    // risk: business logic — black tab under rapid switching
    vi.useFakeTimers();
    try {
      const { owner, children, additions } = stackingOwner(308);
      const instance = manager() as any;
      const bounds = { x: 72, y: 40, width: 1100, height: 720 };
      const ids = ['t1', 't2', 't3', 't4', 't5'];
      const seen = new Set<any>();
      const track = () => { for (const id of ids) { const view = instance.tabs.get(id)?.view; if (view) seen.add(view); } };
      let shown: string | null = null;
      const show = (id: string) => {
        if (shown && shown !== id) instance.setVisible(owner, shown, false);
        if (instance.tabs.has(id)) instance.setVisible(owner, id, true);
        else instance.activate(owner, id, 'main', bounds, CHAT);
        shown = id;
        track();
      };
      instance.markChromeReady(owner);

      for (const id of ids) show(id);
      for (const id of ids) instance.tabs.get(id).view.webContents.listeners['did-finish-load']();

      // t1 and t2 fall asleep; t1's release finishes, t2's is still closing.
      show('t5');
      instance.setVisible(owner, 't5', true);
      const slept1 = releaseHidden(instance, 't1');
      slept1.destroy();
      const slept2 = releaseHidden(instance, 't2');

      for (const id of ['t1', 't3', 't2', 't4', 't1', 't5', 't2']) {
        show(id);
        vi.advanceTimersByTime(5);
      }
      slept2.destroy();
      track();
      for (const id of ids) instance.tabs.get(id).view?.webContents.listeners['did-finish-load']?.();
      vi.advanceTimersByTime(2_000);

      const shownView = instance.tabs.get('t2').view;
      expect(children.at(-1)).toBe(shownView);
      expect(children.filter((view: any) => ids.some(id => instance.tabs.get(id).view === view))).toEqual([shownView]);
      expect(shownView.setBounds).toHaveBeenLastCalledWith(bounds);
      expect(shownView.setVisible).toHaveBeenLastCalledWith(true);
      for (const addition of additions) {
        expect(addition.visible).toBe(true);
        expect(addition.bounds.width).toBeGreaterThan(0);
        expect(addition.bounds.height).toBeGreaterThan(0);
      }
      expect(seen.size).toBeGreaterThan(ids.length);
      expect(throttleCalls([...seen])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // Story S3: a chat tab that becomes another tab type only throttles while it is on screen (#3980)
  // Catches: setBackgroundThrottling running on a hidden/detached view (electron#52844)
  it('S3: notifyTabUpdate toggles throttling only for a visible, attached view', () => {
    // risk: business logic — throttling a hidden view breaks its surface on re-show
    const { owner } = stackingOwner(309);
    const instance = manager() as any;
    const bounds = { x: 0, y: 40, width: 600, height: 400 };
    instance.markChromeReady(owner);
    instance.activate(owner, 'hidden-switch', 'main', bounds, CHAT);
    instance.activate(owner, 'shown-switch', 'main', bounds, CHAT);
    const hidden = instance.tabs.get('hidden-switch').view;
    const shown = instance.tabs.get('shown-switch').view;
    instance.setVisible(owner, 'hidden-switch', false);

    instance.notifyTabUpdate(hidden.webContents, 'hidden-switch', { mode: 'files' });
    expect(hidden.webContents.setBackgroundThrottling).not.toHaveBeenCalled();

    instance.notifyTabUpdate(shown.webContents, 'shown-switch', { mode: 'files' });
    expect(shown.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true);
  });

  // Story S4: while the app boots, chats are not shown before the shell is ready (original behavior)
  // Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
  // Catches: the new attach order, nudges, recovery or recreate path bypassing the chromeReadyOwners gate
  it('S4: before chrome readiness no chat view is added, shown by a nudge, or recovered; readiness attaches it sized', () => {
    // risk: business logic — startup cover must hide chats until the shell paints
    vi.useFakeTimers();
    try {
      const { owner, children, additions } = stackingOwner(310);
      const instance = manager() as any;
      const bounds = { x: 72, y: 40, width: 960, height: 600 };
      instance.activate(owner, 'boot-a', 'main', bounds, CHAT);
      instance.activate(owner, 'boot-b', 'main', bounds, CHAT);
      const a = instance.tabs.get('boot-a').view;
      const b = instance.tabs.get('boot-b').view;
      a.webContents.listeners['did-finish-load']();
      b.webContents.listeners['did-finish-load']();
      instance.recordOpenTiming(b.webContents, 'boot-b', 'firstChatPaint', Date.now());
      expect(instance.recoverPresentation('boot-b')).toBe(false);
      instance.setVisible(owner, 'boot-a', false);
      instance.setVisible(owner, 'boot-a', true);
      instance.setBounds(owner, 'boot-b', bounds);
      vi.advanceTimersByTime(60_000);

      expect(owner.contentView.addChildView).not.toHaveBeenCalled();
      expect(children).toEqual([]);
      expect(nudgeHeights(a).every((height: number) => height === 600)).toBe(true);
      expect(nudgeHeights(b).every((height: number) => height === 600)).toBe(true);

      instance.markChromeReady(owner);
      expect(additions).toEqual([{ view: a, bounds, visible: true }, { view: b, bounds, visible: true }]);
      expect(throttleCalls([a, b])).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('InternalTabViewManager · Start-Page Pills routing, B4 fresh reload & preview containment', () => {
  // Story: Jonathon can open pinned http(s), artifact, paper (with reloadNonce), and dashboard chat prompts from an isolated tab while invalid schemes are rejected
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, A4, A9, B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: openWorkspaceTab dropping browser/artifact/reloadNonce/initialPrompt requests or letting javascript:/data: URLs reach the owning shell
  it('forwards validated browser, artifact, paper reloadNonce, and chat prompt requests only to the owning shell', () => {
    const owner = ownerWindow(401);
    const other = ownerWindow(402);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 800, height: 600 };
    instance.activate(owner, 'chat-1', 'main', bounds, { mode: 'chat' });
    instance.activate(other, 'chat-2', 'other', bounds, { mode: 'chat' });
    const chatWc = instance.tabs.get('chat-1').view.webContents;

    instance.openWorkspaceTab(chatWc, { mode: 'browser', url: 'https://dashboards.example/kpi', title: 'KPI', reuseExisting: true });
    instance.openWorkspaceTab(chatWc, { mode: 'artifact', artifactId: 'art_42', title: 'Report' });
    instance.openWorkspaceTab(chatWc, { mode: 'paper', documentFile: { fileId: 'file_7', path: 'Dashboards/main.html', reloadNonce: 9 } });
    instance.openWorkspaceTab(chatWc, { mode: 'chat', initialPrompt: 'Explain spike', initialPromptMode: 'prefill' });

    expect(owner.webContents.send).toHaveBeenNthCalledWith(1, 'internal-tab-view:open-workspace-tab', {
      mode: 'browser', url: 'https://dashboards.example/kpi', title: 'KPI', reuseExisting: true,
    });
    expect(owner.webContents.send).toHaveBeenNthCalledWith(2, 'internal-tab-view:open-workspace-tab', {
      mode: 'artifact', artifactId: 'art_42', title: 'Report',
    });
    expect(owner.webContents.send).toHaveBeenNthCalledWith(3, 'internal-tab-view:open-workspace-tab', {
      mode: 'paper', documentFile: { fileId: 'file_7', path: 'Dashboards/main.html', collectionId: undefined, reloadNonce: 9 },
    });
    expect(owner.webContents.send).toHaveBeenNthCalledWith(4, 'internal-tab-view:open-workspace-tab', {
      mode: 'chat', initialPrompt: 'Explain spike', initialPromptMode: 'prefill',
    });
    expect(other.webContents.send).not.toHaveBeenCalled();

    expect(() => instance.openWorkspaceTab(chatWc, { mode: 'browser', url: 'javascript:alert(1)' })).toThrow('not allowed');
    expect(() => instance.openWorkspaceTab(chatWc, { mode: 'browser', url: 'data:text/html,<script>1</script>' })).toThrow('not allowed');
    expect(() => instance.openWorkspaceTab(chatWc, { mode: 'chat', initialPrompt: 'x'.repeat(4001) })).toThrow('initialPrompt');
    expect(() => instance.openWorkspaceTab(chatWc, { mode: 'paper', documentFile: { fileId: 'f', path: 'a.html', reloadNonce: Number.NaN } })).toThrow('reloadNonce');
  });

  // Story: When a pinned sulla-file:// HTML file is updated and clicked again, the already-open Paper tab receives a fresh reload signal without stale cache
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (B4; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: reloadDocument or re-activation with a new reloadNonce failing to update the descriptor or notify the live Paper tab, or allowing another window to reload it
  it('pushes fresh reload-document events to live Paper tabs via reloadDocument and activate reloadNonce while rejecting untrusted owners', () => {
    const owner = ownerWindow(403);
    const intruder = ownerWindow(404);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 900, height: 600 };

    instance.activate(owner, 'paper-1', 'main', bounds, {
      id: 'paper-1',
      mode: 'paper',
      documentFile: { fileId: 'file_dash', path: 'Dashboards/index.html', collectionId: 'col_1', reloadNonce: 1 },
    });
    const tab = instance.tabs.get('paper-1');
    tab.view.webContents.send.mockClear();

    // Another window cannot force a reload on this owner's Paper tab.
    instance.reloadDocument(intruder, 'paper-1', { fileId: 'file_dash', reloadNonce: 2 });
    expect(tab.view.webContents.send).not.toHaveBeenCalled();

    // Owner reloadDocument merges documentFile and notifies the live hosted renderer.
    instance.reloadDocument(owner, 'paper-1', { fileId: 'file_dash', reloadNonce: 2 });
    expect(tab.descriptor.documentFile).toEqual({
      fileId: 'file_dash',
      path: 'Dashboards/index.html',
      collectionId: 'col_1',
      reloadNonce: 2,
    });
    expect(tab.view.webContents.send).toHaveBeenCalledExactlyOnceWith('internal-tab-view:reload-document', 'paper-1', {
      fileId: 'file_dash',
      path: 'Dashboards/index.html',
      collectionId: 'col_1',
      reloadNonce: 2,
    });

    // Re-activating with the same reloadNonce does not spuriously reload; a newer reloadNonce does.
    tab.view.webContents.send.mockClear();
    instance.activate(owner, 'paper-1', 'main', bounds, {
      id: 'paper-1',
      mode: 'paper',
      documentFile: { fileId: 'file_dash', path: 'Dashboards/index.html', collectionId: 'col_1', reloadNonce: 2 },
    });
    expect(tab.view.webContents.send).not.toHaveBeenCalledWith('internal-tab-view:reload-document', expect.anything(), expect.anything());

    instance.activate(owner, 'paper-1', 'main', bounds, {
      id: 'paper-1',
      mode: 'paper',
      documentFile: { fileId: 'file_dash', path: 'Dashboards/index.html', collectionId: 'col_1', reloadNonce: 3 },
    });
    expect(tab.view.webContents.send).toHaveBeenCalledWith('internal-tab-view:reload-document', 'paper-1', {
      fileId: 'file_dash',
      path: 'Dashboards/index.html',
      collectionId: 'col_1',
      reloadNonce: 3,
    });
  });

  // Story: Internal tab views deny all raw child popup windows (preview-initiated, opaque/noreferrer, and host-initiated) while containing preview iframe navigations and permitting trusted host preview transitions
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A8, B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2; remediation b5f2df88 MF-1/MF-2)
  // Catches: preview or host popups spawning privileged BrowserWindows, opaque/noreferrer frames targeting app:/file:, or preview iframes escaping same-token origin while breaking host preview reloads/transitions
  it('denies all popup windows and contains preview iframe navigations while allowing trusted host preview transitions', () => {
    const owner = ownerWindow(405);
    const instance = manager() as any;
    let windowOpenHandler: ((details: any) => { action: string }) | undefined;

    instance.activate(owner, 'paper-preview', 'main', { x: 0, y: 0, width: 800, height: 600 }, { mode: 'paper' });
    const tab = instance.tabs.get('paper-preview');
    const wc = tab.view.webContents;
    wc.setWindowOpenHandler = vi.fn((fn: typeof windowOpenHandler) => { windowOpenHandler = fn; });
    wc.mainFrame = { framesInSubtree: [{ url: 'sulla-files-preview://tok-a/index.html' }] };
    instance.installPreviewContainment(wc);

    // MF-1: Unconditional deny for preview-initiated popups (external, cross-token, AND same-token).
    expect(windowOpenHandler!({ frame: { url: 'sulla-files-preview://tok-a/index.html' }, url: 'https://evil.example/phish' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ frame: { url: 'sulla-files-preview://tok-a/index.html' }, url: 'sulla-files-preview://tok-b/secret.html' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ frame: { url: 'sulla-files-preview://tok-a/index.html' }, url: 'sulla-files-preview://tok-a/sub.html' })).toEqual({ action: 'deny' });
    // MF-1: Opaque / noreferrer preview frames targeting external, app:, or file: schemes are all denied.
    expect(windowOpenHandler!({ url: 'https://evil.example/noreferrer' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ url: 'app://./agent.html' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ url: 'file:///etc/passwd' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ frame: { url: 'about:blank' }, url: 'app://./agent.html' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ frame: { url: 'about:srcdoc' }, url: 'file:///Users/test/secret.txt' })).toEqual({ action: 'deny' });
    // MF-1: Host-initiated popups also default-deny (matching window/index.ts), even when no preview frame is mounted.
    expect(windowOpenHandler!({ frame: { url: 'app://./agent.html' }, url: 'https://example.com' })).toEqual({ action: 'deny' });
    wc.mainFrame = { framesInSubtree: [] };
    expect(windowOpenHandler!({ frame: { url: 'app://./agent.html' }, url: 'app://./other.html' })).toEqual({ action: 'deny' });
    expect(windowOpenHandler!({ frame: { url: 'file:///app/index.html' }, url: 'https://example.com' })).toEqual({ action: 'deny' });

    const navHandler = wc.listeners['will-frame-navigate'];
    // Preview-initiated cross-origin and cross-token navigations are blocked.
    const externalNav = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, url: 'https://evil.example', preventDefault: vi.fn() };
    navHandler(externalNav);
    expect(externalNav.preventDefault).toHaveBeenCalledOnce();

    const crossTokenNav = { isMainFrame: false, frame: { url: 'about:blank' }, initiator: { url: 'sulla-files-preview://tok-a/index.html' }, url: 'sulla-files-preview://tok-b/other.html', preventDefault: vi.fn() };
    navHandler(crossTokenNav);
    expect(crossTokenNav.preventDefault).toHaveBeenCalledOnce();

    const sameTokenNav = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, url: 'sulla-files-preview://tok-a/details.html', preventDefault: vi.fn() };
    navHandler(sameTokenNav);
    expect(sameTokenNav.preventDefault).not.toHaveBeenCalled();

    // MF-2: Host-initiated iframe transitions are permitted for about:srcdoc, about:blank, and fresh preview tokens.
    const hostToSrcdoc = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, initiator: { url: 'app://./agent.html' }, url: 'about:srcdoc', preventDefault: vi.fn() };
    navHandler(hostToSrcdoc);
    expect(hostToSrcdoc.preventDefault).not.toHaveBeenCalled();

    const hostToBlank = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, initiator: 'file:///app/agent.html', url: 'about:blank', preventDefault: vi.fn() };
    navHandler(hostToBlank);
    expect(hostToBlank.preventDefault).not.toHaveBeenCalled();

    const hostToFreshToken = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, initiator: { url: 'app://./agent.html' }, url: 'sulla-files-preview://tok-rotated/index.html', preventDefault: vi.fn() };
    navHandler(hostToFreshToken);
    expect(hostToFreshToken.preventDefault).not.toHaveBeenCalled();

    // MF-2: Non-preview host-initiated iframe targets (external, file:, or empty-host preview URL) are blocked.
    const hostToEvil = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, initiator: { url: 'app://./agent.html' }, url: 'https://evil.example/', preventDefault: vi.fn() };
    navHandler(hostToEvil);
    expect(hostToEvil.preventDefault).toHaveBeenCalledOnce();

    const hostToFile = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, initiator: { url: 'app://./agent.html' }, url: 'file:///etc/passwd', preventDefault: vi.fn() };
    navHandler(hostToFile);
    expect(hostToFile.preventDefault).toHaveBeenCalledOnce();

    const hostToEmptyPreviewHost = { isMainFrame: false, frame: { url: 'sulla-files-preview://tok-a/index.html' }, initiator: { url: 'app://./agent.html' }, url: 'sulla-files-preview:///index.html', preventDefault: vi.fn() };
    navHandler(hostToEmptyPreviewHost);
    expect(hostToEmptyPreviewHost.preventDefault).toHaveBeenCalledOnce();
  });

  // Story: Triggering Tab Reload or Cmd+R on a Paper tab pushes an in-place reload-document nonce for live views and recovers crashed or destroyed Paper views cleanly
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N12)
  // Catches: Cmd+R or reload() failing to reload a live Paper tab via reloadNonce or failing to revive a crashed/destroyed Paper WebContentsView
  it('reloads live Paper tabs via reload-document nonce and revives crashed or destroyed Paper views on reload/Cmd+R', () => {
    const owner = ownerWindow(912);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 900, height: 640 };

    instance.markChromeReady(owner);
    instance.activate(owner, 'paper-reload', 'main', bounds, {
      id:           'paper-reload',
      mode:         'paper',
      documentFile: { fileId: 'file-r1', path: 'Reports/kpi.html', collectionId: 'col-1', reloadNonce: 1 },
    });

    const tab = instance.tabs.get('paper-reload');
    const firstView = tab.view;
    firstView.webContents.send.mockClear();

    // 1. Live Paper tab: Cmd+R (reloadVisibleTab) bumps reloadNonce and pushes internal-tab-view:reload-document without reloading whole WebContents.
    expect(instance.reloadVisibleTab(owner)).toBe(true);
    expect(firstView.webContents.send).toHaveBeenCalledWith('internal-tab-view:reload-document', 'paper-reload', {
      fileId:       'file-r1',
      path:         'Reports/kpi.html',
      collectionId: 'col-1',
      reloadNonce:  2,
    });
    expect(firstView.webContents.reload).not.toHaveBeenCalled();

    // 2. Crashed Paper tab: Cmd+R (reloadVisibleTab) recovers the crashed view with a fresh WebContentsView and attaches it.
    tab.crashed = true;
    tab.visible = false;
    owner.contentView.addChildView.mockClear();
    expect(instance.reloadVisibleTab(owner)).toBe(true);
    expect(tab.crashed).toBe(false);
    expect(tab.view).not.toBe(firstView);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(tab.view);
    expect(tab.descriptor.documentFile.reloadNonce).toBe(3);

    // 3. Destroyed Paper view while still visible: reloadVisibleTab and reloadDocument both recover cleanly.
    const secondView = tab.view;
    secondView.webContents.isDestroyed = () => true;
    owner.contentView.addChildView.mockClear();
    expect(instance.reloadVisibleTab(owner)).toBe(true);
    expect(tab.view).not.toBe(secondView);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(tab.view);
    expect(tab.descriptor.documentFile.reloadNonce).toBe(4);
  });

  // Story: Reloading a Paper tab enforces a strictly monotonic reloadNonce even when rapid reloads reuse the same timestamp or pass stale nonces
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N12; PR #4261)
  // Catches: two rapid reloads within the same millisecond sharing a reloadNonce and silently skipping the second DocumentPage reload
  it('enforces strictly monotonic reloadNonce in reloadDocument across duplicate, lower, or omitted nonces', () => {
    const owner = ownerWindow(913);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 900, height: 640 };

    instance.markChromeReady(owner);
    instance.activate(owner, 'paper-mono', 'main', bounds, {
      id:           'paper-mono',
      mode:         'paper',
      documentFile: { fileId: 'file-m1', path: 'Reports/kpi.html', collectionId: 'col-1', reloadNonce: 10 },
    });

    const tab = instance.tabs.get('paper-mono');
    const send = tab.view.webContents.send;
    send.mockClear();

    // Same nonce (e.g. Date.now() collision within 1ms) -> bumped to 11.
    instance.reloadDocument(owner, 'paper-mono', { fileId: 'file-m1', path: 'Reports/kpi.html', collectionId: 'col-1', reloadNonce: 10 });
    expect(send).toHaveBeenLastCalledWith('internal-tab-view:reload-document', 'paper-mono', expect.objectContaining({ reloadNonce: 11 }));

    // Lower stale nonce -> bumped to 12.
    instance.reloadDocument(owner, 'paper-mono', { fileId: 'file-m1', path: 'Reports/kpi.html', collectionId: 'col-1', reloadNonce: 3 });
    expect(send).toHaveBeenLastCalledWith('internal-tab-view:reload-document', 'paper-mono', expect.objectContaining({ reloadNonce: 12 }));

    // Omitted nonce -> bumped to 13.
    instance.reloadDocument(owner, 'paper-mono', { fileId: 'file-m1', path: 'Reports/kpi.html', collectionId: 'col-1' });
    expect(send).toHaveBeenLastCalledWith('internal-tab-view:reload-document', 'paper-mono', expect.objectContaining({ reloadNonce: 13 }));
    expect(tab.descriptor.documentFile.reloadNonce).toBe(13);
  });

  // Story: Reloading a background tab keeps it hidden instead of stealing focus or covering the foreground tab, and guards against destroyed owners
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N12; PR #4261)
  // Catches: context-menu Reload Tab on an inactive tab forcing tab.visible=true and attaching its WebContentsView over the active tab
  it('preserves hidden visibility when reloading background live, crashed, or paper tabs', () => {
    const owner = ownerWindow(914);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 900, height: 640 };

    instance.markChromeReady(owner);
    instance.activate(owner, 'bg-chat', 'main', bounds, { id: 'bg-chat', mode: 'chat' });
    instance.activate(owner, 'bg-paper', 'main', bounds, {
      id:           'bg-paper',
      mode:         'paper',
      documentFile: { fileId: 'file-bg', path: 'Reports/bg.html', collectionId: 'col-1', reloadNonce: 1 },
    });
    // Switch foreground focus to fg-tab so bg-chat and bg-paper are background tabs.
    instance.setVisible(owner, 'bg-chat', false);
    instance.setVisible(owner, 'bg-paper', false);
    instance.activate(owner, 'fg-tab', 'main', bounds, { id: 'fg-tab', mode: 'chat' });

    const bgChat = instance.tabs.get('bg-chat');
    const bgPaper = instance.tabs.get('bg-paper');
    owner.contentView.addChildView.mockClear();
    bgChat.view.setVisible.mockClear();
    bgChat.view.webContents.reload.mockClear();
    bgPaper.view.webContents.send.mockClear();

    // 1. Live background chat tab reloads in place without becoming visible or attaching.
    instance.reload(owner, 'bg-chat');
    expect(bgChat.visible).toBe(false);
    expect(bgChat.view.setVisible).toHaveBeenCalledWith(false);
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    expect(bgChat.view.webContents.reload).toHaveBeenCalledOnce();

    // 2. Background paper tab reloads via reload-document without becoming visible or attaching.
    instance.reload(owner, 'bg-paper');
    expect(bgPaper.visible).toBe(false);
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    expect(bgPaper.view.webContents.send).toHaveBeenCalledWith('internal-tab-view:reload-document', 'bg-paper', expect.objectContaining({ reloadNonce: 2 }));

    // 3. Crashed background chat tab recreates/reloads while staying hidden (never attached over fg-tab).
    bgChat.crashed = true;
    bgChat.view.webContents.isDestroyed = () => true;
    owner.contentView.addChildView.mockClear();
    instance.reload(owner, 'bg-chat');
    expect(bgChat.crashed).toBe(false);
    expect(bgChat.visible).toBe(false);
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();

    // 4. Destroyed owner during background reload of destroyed view returns safely without creating a view.
    bgChat.view.webContents.isDestroyed = () => true;
    const prevView = bgChat.view;
    owner.isDestroyed = () => true;
    instance.reload(owner, 'bg-chat');
    expect(bgChat.view).toBe(prevView);
  });

  // Story: Stale lower or omitted reloadNonce on activate() or notifyTabUpdate() never regresses stored reloadNonce or triggers a spurious reload
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11, N12)
  // Catches: activate() firing spurious reload-document on a stale lower nonce, or notifyTabUpdate()/activate() regressing reloadNonce back to undefined or a smaller number
  it('preserves monotonic reloadNonce across activate() and notifyTabUpdate() and uses strict > reload check on activate()', () => {
    const owner = ownerWindow(917);
    const instance = manager() as any;
    const bounds = { x: 0, y: 0, width: 900, height: 640 };

    instance.markChromeReady(owner);
    instance.activate(owner, 'paper-mono-sync', 'main', bounds, {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'kpi.html',
      documentFile: { fileId: 'file-m2', path: 'Reports/kpi.html', collectionId: 'col-1', reloadNonce: 5 },
    });

    const tab = instance.tabs.get('paper-mono-sync');
    const viewSend = tab.view.webContents.send;
    viewSend.mockClear();
    owner.webContents.send.mockClear();

    // 1. activate() with stale lower nonce (3 < 5): no spurious reload-document, stored nonce stays 5.
    instance.activate(owner, 'paper-mono-sync', 'main', bounds, {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'kpi.html',
      documentFile: { fileId: 'file-m2', path: 'Reports/kpi.html', collectionId: 'col-1', reloadNonce: 3 },
    });
    expect(viewSend).not.toHaveBeenCalledWith('internal-tab-view:reload-document', expect.anything(), expect.anything());
    expect(tab.descriptor.documentFile.reloadNonce).toBe(5);

    // 2. activate() with omitted nonce: no spurious reload-document, stored nonce stays 5.
    instance.activate(owner, 'paper-mono-sync', 'main', bounds, {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'kpi.html',
      documentFile: { fileId: 'file-m2', path: 'Reports/kpi.html', collectionId: 'col-1' },
    });
    expect(viewSend).not.toHaveBeenCalledWith('internal-tab-view:reload-document', expect.anything(), expect.anything());
    expect(tab.descriptor.documentFile.reloadNonce).toBe(5);

    // 3. notifyTabUpdate() with omitted nonce (e.g. relative nav flush) preserves reloadNonce 5 on both tab.descriptor and owner IPC.
    instance.notifyTabUpdate(tab.view.webContents, 'paper-mono-sync', {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'details.html',
      documentFile: { fileId: 'file-m3', path: 'Reports/details.html', collectionId: 'col-1' },
    });
    expect(tab.descriptor.documentFile).toEqual({
      fileId:       'file-m3',
      path:         'Reports/details.html',
      collectionId: 'col-1',
      reloadNonce:  5,
    });
    expect(owner.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:updated', 'paper-mono-sync', expect.objectContaining({
      title:        'details.html',
      documentFile: { fileId: 'file-m3', path: 'Reports/details.html', collectionId: 'col-1', reloadNonce: 5 },
    }));

    // 4. notifyTabUpdate() with stale lower nonce (2 < 5) still preserves 5.
    instance.notifyTabUpdate(tab.view.webContents, 'paper-mono-sync', {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'details.html',
      documentFile: { fileId: 'file-m3', path: 'Reports/details.html', collectionId: 'col-1', reloadNonce: 2 },
    });
    expect(tab.descriptor.documentFile.reloadNonce).toBe(5);
    expect(owner.webContents.send).toHaveBeenLastCalledWith('internal-tab-view:updated', 'paper-mono-sync', expect.objectContaining({
      documentFile: expect.objectContaining({ reloadNonce: 5 }),
    }));

    // 5. notifyTabUpdate() with higher nonce (8 >= 5) advances to 8, and activate() with higher nonce (9 > 8) pushes reload-document.
    instance.notifyTabUpdate(tab.view.webContents, 'paper-mono-sync', {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'details.html',
      documentFile: { fileId: 'file-m3', path: 'Reports/details.html', collectionId: 'col-1', reloadNonce: 8 },
    });
    expect(tab.descriptor.documentFile.reloadNonce).toBe(8);

    instance.activate(owner, 'paper-mono-sync', 'main', bounds, {
      id:           'paper-mono-sync',
      mode:         'paper',
      title:        'details.html',
      documentFile: { fileId: 'file-m3', path: 'Reports/details.html', collectionId: 'col-1', reloadNonce: 9 },
    });
    expect(viewSend).toHaveBeenCalledWith('internal-tab-view:reload-document', 'paper-mono-sync', {
      fileId:       'file-m3',
      path:         'Reports/details.html',
      collectionId: 'col-1',
      reloadNonce:  9,
    });
    expect(tab.descriptor.documentFile.reloadNonce).toBe(9);
  });
});
