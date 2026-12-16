// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts, and it comes back after the
// vault unlock prompt, a shell reload (Cmd+R) or a shell crash, without a blank pane.
// Asked: 2026-12-15 ("the chat you had open shows as soon as Sulla starts")
// Source: review fixes for the "Chat tab shows at launch" epic (PR #3965: M1, S1, S2, S5).
// Catches: a shell overlay that outlives the shell document that raised it (chat never
// reattaches), a re-show that nudges bounds every time (visible width flicker), Cmd+R reloading
// the hidden chat instead of the unlock screen, and a chat renderer left un-throttled and
// "visible" behind the overlay.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatViewRepainter } from './ChatViewRepainter';
import { InternalTabViewManager } from './internalTabViewManager';

import Logging from '@pkg/utils/logging';

vi.mock('electron', () => ({
  default:         { app: { isPackaged: false } },
  app:             { isPackaged: false },
  WebContentsView: class {
    constructor(public options: any) {}
    webContents = {
      loadURL:                 vi.fn().mockResolvedValue(undefined),
      send:                    vi.fn(),
      invalidate:              vi.fn(),
      setBackgroundThrottling: vi.fn(),
      on:                      vi.fn((event: string, listener: (...args: any[]) => void) => { (this as any).webContents.listeners[event] = listener }),
      once:                    vi.fn(),
      listeners:               {} as Record<string, (...args: any[]) => void>,
      isDestroyed:             () => false,
      isLoading:               () => false,
      focus:                   vi.fn(),
      close:                   vi.fn(),
      reload:                  vi.fn(),
      reloadIgnoringCache:     vi.fn(),
      isFocused:               vi.fn(() => false),
    };

    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();
  },
}));

const BOUNDS = { x: 0, y: 40, width: 800, height: 600 };

/** A shell BrowserWindow whose webContents records the listeners the manager registers. */
class ShellWindowFixture {
  private readonly closedListeners: (() => void)[] = [];
  readonly listeners:               Record<string, (...args: any[]) => void> = {};
  readonly webContents = {
    send: vi.fn(),
    on:   vi.fn((event: string, listener: (...args: any[]) => void) => { this.listeners[event] = listener }),
  };

  readonly contentView = { addChildView: vi.fn(), removeChildView: vi.fn() };
  readonly once = vi.fn((event: string, listener: () => void) => { if (event === 'closed') this.closedListeners.push(listener); });

  constructor(readonly id: number) {}

  isDestroyed(): boolean { return false }

  /** Electron 25+ form: frame details on the event object. */
  navigate(details: { isMainFrame: boolean; isSameDocument: boolean }): void {
    this.listeners['did-start-navigation'](details, 'app://./index.html', details.isSameDocument, details.isMainFrame);
  }

  /** Deprecated positional form: (event, url, isInPlace, isMainFrame) with an empty event. */
  navigatePositional(isInPlace: boolean, isMainFrame: boolean): void {
    this.listeners['did-start-navigation']({}, 'app://./index.html', isInPlace, isMainFrame);
  }

  crash(): void {
    this.listeners['render-process-gone']({}, { reason: 'crashed' });
  }
}

/** Holds ChatViewRepainter's next-tick callbacks until the test runs them. */
class ManualTick {
  private readonly queue: (() => void)[] = [];
  readonly schedule = (callback: () => void): void => { this.queue.push(callback) };
  get pending(): number { return this.queue.length }
  flush(): void { this.queue.splice(0).forEach(callback => callback()) }
}

/** Manager plus a spied repainter so specs can tell the nudge path from the same-task repaint. */
class ManagerFixture {
  readonly tick = new ManualTick();
  readonly repainter = new ChatViewRepainter(this.tick.schedule);
  readonly attachedAfterLoad = vi.spyOn(this.repainter, 'attachedAfterLoad');
  readonly loadedWhileAttached = vi.spyOn(this.repainter, 'loadedWhileAttached');
  readonly manager = new (InternalTabViewManager as any)({ chatViewRepainter: this.repainter });

  tab(id: string): any { return this.manager.tabs.get(id) }

  /** A chat tab, shown in a ready shell, loaded and through its first (nudged) repaint. */
  loadedAttachedChat(owner: ShellWindowFixture, id = 'chat'): any {
    this.manager.markChromeReady(owner);
    this.manager.activate(owner, id, 'main', BOUNDS, { mode: 'chat' });
    const tab = this.tab(id);
    tab.view.webContents.listeners['did-finish-load']();
    this.tick.flush();
    return tab;
  }
}

/** The view's bounds / invalidate / visibility calls from its latest attach onward, in call order. */
const paintTimeline = (owner: ShellWindowFixture, view: any): string[] => {
  const attachedAt = owner.contentView.addChildView.mock.invocationCallOrder.at(-1) ?? 0;
  const events: [number, string][] = [
    [attachedAt, 'attach'],
    ...view.setBounds.mock.calls.map((call: any[], index: number) => [view.setBounds.mock.invocationCallOrder[index], `bounds:${ call[0].width }`]),
    ...view.webContents.invalidate.mock.invocationCallOrder.map((order: number) => [order, 'invalidate']),
    ...view.webContents.send.mock.calls.flatMap((call: any[], index: number) => (call[0] === 'internal-tab-view:visibility'
      ? [[view.webContents.send.mock.invocationCallOrder[index], `visible:${ call[1] }`]]
      : [])),
  ];

  return events.filter(([order]) => order >= attachedAt).sort(([a], [b]) => a - b).map(([, label]) => label);
};

const clearViewMocks = (view: any): void => {
  view.setBounds.mockClear();
  view.setVisible.mockClear();
  view.webContents.send.mockClear();
  view.webContents.invalidate.mockClear();
  view.webContents.setBackgroundThrottling.mockClear();
  view.webContents.reload.mockClear();
  view.webContents.reloadIgnoringCache.mockClear();
};

describe('InternalTabViewManager · shell overlay review fixes', () => {
  let info: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    info = vi.spyOn(Logging.sulla, 'info').mockImplementation(() => undefined as any);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    info.mockRestore();
    warn.mockRestore();
    vi.useRealTimers();
  });

  describe('M1: a shell reload or crash drops the overlay it raised', () => {
    it('a main-frame navigation (event-object form) clears the overlay, so chrome-ready from the new shell attaches the chat', () => {
      // risk: after Cmd+R with the vault overlay up, the chat never comes back (blank pane)
      const owner = new ShellWindowFixture(601);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);
      expect(chat.attached).toBe(false);
      owner.contentView.addChildView.mockClear();

      owner.navigate({ isMainFrame: true, isSameDocument: false });
      expect(owner.contentView.addChildView).not.toHaveBeenCalled();
      // The fresh shell's gate: shell-overlay(false) (now a no-op), then chrome-ready.
      fx.manager.setShellOverlay(owner, false);
      fx.manager.markChromeReady(owner);

      expect(chat.attached).toBe(true);
      expect(owner.contentView.addChildView).toHaveBeenCalledWith(chat.view);
    });

    it('also clears on the deprecated positional did-start-navigation arguments', () => {
      // risk: an Electron build that still passes (event, url, isInPlace, isMainFrame) keeps the overlay forever
      const owner = new ShellWindowFixture(602);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);

      owner.navigatePositional(false, true);
      fx.manager.markChromeReady(owner);

      expect(chat.attached).toBe(true);
    });

    it('clears on a shell renderer crash (render-process-gone), so the recovered shell reattaches the chat', () => {
      // risk: a shell crash under the vault overlay leaves the chat detached after recovery
      const owner = new ShellWindowFixture(603);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);

      owner.crash();
      fx.manager.markChromeReady(owner);

      expect(chat.attached).toBe(true);
    });

    it.each([
      ['in-place (same-document) navigation, event-object form', (owner: ShellWindowFixture) => owner.navigate({ isMainFrame: true, isSameDocument: true })],
      ['subframe navigation, event-object form', (owner: ShellWindowFixture) => owner.navigate({ isMainFrame: false, isSameDocument: false })],
      ['in-place navigation, positional form', (owner: ShellWindowFixture) => owner.navigatePositional(true, true)],
      ['subframe navigation, positional form', (owner: ShellWindowFixture) => owner.navigatePositional(false, false)],
    ])('a %s does not clear the overlay', (_label, navigate) => {
      // risk: a hash change or iframe in the shell attaches the chat over the vault unlock prompt
      const owner = new ShellWindowFixture(604);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);
      owner.contentView.addChildView.mockClear();

      navigate(owner);
      fx.manager.markChromeReady(owner);
      fx.manager.setVisible(owner, 'chat', true);

      expect(chat.attached).toBe(false);
      expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    });

    it('a reloaded shell whose vault is still locked re-raises the overlay before chrome-ready and the chat stays detached', () => {
      // risk: the reload path attaches the chat over a still-locked vault prompt
      const owner = new ShellWindowFixture(605);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);
      owner.navigate({ isMainFrame: true, isSameDocument: false });
      owner.contentView.addChildView.mockClear();

      fx.manager.setShellOverlay(owner, true);
      fx.manager.markChromeReady(owner);

      expect(chat.attached).toBe(false);
      expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    });

    it('registers the shell listeners once per window, not once per call', () => {
      // risk: listener leak on every activation (MaxListenersExceeded, repeated clears)
      const owner = new ShellWindowFixture(606);
      const fx = new ManagerFixture();
      fx.loadedAttachedChat(owner);
      fx.manager.activate(owner, 'second', 'main', BOUNDS, { mode: 'chat' });
      fx.manager.setShellOverlay(owner, true);
      fx.manager.setShellOverlay(owner, false);
      fx.manager.setShellOverlay(owner, true);

      const registered = owner.webContents.on.mock.calls.map(([event]) => event);
      expect(registered.filter(event => event === 'did-start-navigation')).toHaveLength(1);
      expect(registered.filter(event => event === 'render-process-gone')).toHaveLength(1);
    });
  });

  describe('S1: nudge only on the first attach after load or the reattach after an overlay', () => {
    it('a loaded chat hidden and shown again gets its true bounds once and a same-task repaint, no nudge', () => {
      // risk: every tab switch nudges the width by 1 px (visible flicker / reflow)
      const owner = new ShellWindowFixture(611);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      expect(fx.attachedAfterLoad).not.toHaveBeenCalled();
      fx.manager.setVisible(owner, 'chat', false);
      clearViewMocks(chat.view);
      fx.attachedAfterLoad.mockClear();

      fx.manager.setVisible(owner, 'chat', true);

      expect(fx.attachedAfterLoad).not.toHaveBeenCalled();
      expect(chat.view.setBounds.mock.calls).toEqual([[BOUNDS]]);
      expect(chat.view.webContents.invalidate).toHaveBeenCalledOnce();
      expect(fx.tick.pending).toBe(0);
      expect(paintTimeline(owner, chat.view)).toEqual(['attach', 'bounds:800', 'invalidate', 'visible:true']);
    });

    it('the first attach after did-finish-load while detached still nudges (width-1, restored next tick)', () => {
      // risk: a chat that loaded before the shell painted stays blank (macOS skips the paint)
      const owner = new ShellWindowFixture(612);
      const fx = new ManagerFixture();
      fx.manager.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      const chat = fx.tab('chat');
      chat.view.webContents.listeners['did-finish-load']();

      fx.manager.markChromeReady(owner);

      expect(fx.attachedAfterLoad).toHaveBeenCalledOnce();
      expect(paintTimeline(owner, chat.view)).toEqual(['attach', 'bounds:799']);
      fx.tick.flush();
      expect(paintTimeline(owner, chat.view)).toEqual(['attach', 'bounds:799', 'bounds:800', 'invalidate', 'visible:true']);
    });

    it('the reattach after setShellOverlay(false) still nudges, even with unchanged bounds', () => {
      // risk: the chat stays blank after the vault unlocks
      const owner = new ShellWindowFixture(613);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);
      clearViewMocks(chat.view);
      fx.attachedAfterLoad.mockClear();

      fx.manager.setShellOverlay(owner, false);

      expect(fx.attachedAfterLoad).toHaveBeenCalledOnce();
      expect(paintTimeline(owner, chat.view)).toEqual(['attach', 'bounds:799']);
      fx.tick.flush();
      expect(paintTimeline(owner, chat.view)).toEqual(['attach', 'bounds:799', 'bounds:800', 'invalidate', 'visible:true']);

      // The next ordinary hide/show after that reattach goes back to the same-task path.
      fx.manager.setVisible(owner, 'chat', false);
      fx.attachedAfterLoad.mockClear();
      fx.manager.setVisible(owner, 'chat', true);
      expect(fx.attachedAfterLoad).not.toHaveBeenCalled();
      expect(fx.tick.pending).toBe(0);
    });

    it('a chat that never finished loading is not nudged when the overlay clears', () => {
      // risk: nudging a still-loading view repaints nothing and wastes the one-shot nudge
      const owner = new ShellWindowFixture(614);
      const fx = new ManagerFixture();
      fx.manager.markChromeReady(owner);
      fx.manager.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      fx.manager.setShellOverlay(owner, true);

      fx.manager.setShellOverlay(owner, false);

      expect(fx.tab('chat').attached).toBe(true);
      expect(fx.attachedAfterLoad).not.toHaveBeenCalled();
      expect(fx.tick.pending).toBe(0);
    });
  });

  describe('S2: Cmd+R with the overlay up reloads the shell, not the hidden chat', () => {
    it('visibleTabFor is null and reloadVisibleTab returns false without reloading the chat view', () => {
      // risk: Cmd+R on the unlock screen silently reloads the hidden chat (lost draft) instead of the shell
      const owner = new ShellWindowFixture(621);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      expect(fx.manager.visibleTabFor(owner)).toBe('chat');
      fx.manager.setShellOverlay(owner, true);

      expect(fx.manager.visibleTabFor(owner)).toBeNull();
      expect(fx.manager.reloadVisibleTab(owner, false)).toBe(false);
      expect(fx.manager.reloadVisibleTab(owner, true)).toBe(false);
      expect(chat.view.webContents.reload).not.toHaveBeenCalled();
      expect(chat.view.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
      expect(chat.attached).toBe(false);
    });

    it('once the overlay clears, Cmd+R targets the chat again', () => {
      // risk: the S2 guard sticks and Cmd+R stops reloading the chat after unlock
      const owner = new ShellWindowFixture(622);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      fx.manager.setShellOverlay(owner, true);
      fx.manager.setShellOverlay(owner, false);

      expect(fx.manager.reloadVisibleTab(owner, false)).toBe(true);
      expect(chat.view.webContents.reload).toHaveBeenCalledOnce();
    });
  });

  describe('S5: the chat renderer behind the overlay is told it is hidden and throttled', () => {
    it('an attached chat view gets visibility false, setVisible(false) and setBackgroundThrottling(true)', () => {
      // risk: a hidden chat keeps rendering at full rate and thinks it is visible behind the unlock screen
      const owner = new ShellWindowFixture(631);
      const fx = new ManagerFixture();
      const chat = fx.loadedAttachedChat(owner);
      clearViewMocks(chat.view);

      fx.manager.setShellOverlay(owner, true);

      expect(chat.view.webContents.send).toHaveBeenCalledWith('internal-tab-view:visibility', false);
      expect(chat.view.setVisible).toHaveBeenCalledWith(false);
      expect(chat.view.webContents.setBackgroundThrottling).toHaveBeenCalledWith(true);
      expect(owner.contentView.removeChildView).toHaveBeenCalledWith(chat.view);

      // attach() undoes all three when the overlay clears.
      clearViewMocks(chat.view);
      fx.manager.setShellOverlay(owner, false);
      expect(chat.view.webContents.send).toHaveBeenCalledWith('internal-tab-view:visibility', true);
      expect(chat.view.setVisible).toHaveBeenLastCalledWith(true);
      expect(chat.view.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);
    });

    it('a non-chat view and an unattached chat view get none of these', () => {
      // risk: throttling or hiding views the overlay does not own (files tab, background chat)
      const owner = new ShellWindowFixture(632);
      const fx = new ManagerFixture();
      fx.manager.markChromeReady(owner);
      fx.manager.activate(owner, 'files', 'main', BOUNDS, { mode: 'files' });
      fx.manager.activate(owner, 'hidden-chat', 'main', BOUNDS, { mode: 'chat' });
      fx.manager.setVisible(owner, 'hidden-chat', false);
      const files = fx.tab('files');
      const hiddenChat = fx.tab('hidden-chat');
      expect(files.attached).toBe(true);
      expect(hiddenChat.attached).toBe(false);
      clearViewMocks(files.view);
      clearViewMocks(hiddenChat.view);

      fx.manager.setShellOverlay(owner, true);

      for (const view of [files.view, hiddenChat.view]) {
        expect(view.webContents.send).not.toHaveBeenCalledWith('internal-tab-view:visibility', false);
        expect(view.setVisible).not.toHaveBeenCalled();
        expect(view.webContents.setBackgroundThrottling).not.toHaveBeenCalled();
      }
    });

    it('a chat activated before the shell was ready (never attached) gets none of these', () => {
      // risk: a launch-time overlay throttles a restored chat that was never shown
      const owner = new ShellWindowFixture(633);
      const fx = new ManagerFixture();
      fx.manager.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      const chat = fx.tab('chat');
      clearViewMocks(chat.view);

      fx.manager.setShellOverlay(owner, true);

      expect(chat.view.webContents.send).not.toHaveBeenCalledWith('internal-tab-view:visibility', false);
      expect(chat.view.setVisible).not.toHaveBeenCalled();
      expect(chat.view.webContents.setBackgroundThrottling).not.toHaveBeenCalled();
    });
  });
});
