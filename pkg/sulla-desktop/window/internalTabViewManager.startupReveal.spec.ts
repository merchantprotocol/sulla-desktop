// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts, not a black/blue blank pane
// Asked: 2026-12-15 ("the chat you had open shows as soon as Sulla starts") and
//        2026-12-14 ("new chat tabs open fast and show the chat")
// Evidence: launch 2026-12-15 23:22:26Z on build 663802c6 — restored chat tab loaded in 0.44 s
//           but was never attached; [TabOpen] outcome=timeout at +15 s; backends ready at +21.5 s.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default: { app: { isPackaged: false } },
  app: { isPackaged: false },
  WebContentsView: class {
    constructor(public options: any) {}
    webContents = {
      loadURL: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      invalidate: vi.fn(),
      setBackgroundThrottling: vi.fn(),
      on: vi.fn((event: string, listener: (...args: any[]) => void) => { (this as any).webContents.listeners[event] = listener; }),
      once: vi.fn(),
      listeners: {} as Record<string, (...args: any[]) => void>,
      isDestroyed: () => false,
      focus: vi.fn(),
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

import { ChatViewRepainter } from './ChatViewRepainter';
import { InternalTabViewManager } from './internalTabViewManager';

import Logging from '@pkg/utils/logging';

const LAUNCH = Date.parse('2026-12-15T23:22:28.288Z');
const BOUNDS = { x: 0, y: 40, width: 800, height: 600 };
const CHAT = { id: 'tab_mxpbmol6_fs2bxh', mode: 'chat' };

const ownerWindow = (id: number) => {
  const closedListeners: (() => void)[] = [];
  /** Shell webContents listeners (did-start-navigation, render-process-gone) the manager registers. */
  const listeners: Record<string, (...args: any[]) => void> = {};
  return {
    id,
    isDestroyed: () => false,
    once: vi.fn((event: string, listener: () => void) => { if (event === 'closed') closedListeners.push(listener); }),
    webContents: {
      send: vi.fn(),
      on: vi.fn((event: string, listener: (...args: any[]) => void) => { listeners[event] = listener; }),
      listeners,
    },
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    close: () => closedListeners.forEach(listener => listener()),
  };
};
/** Holds ChatViewRepainter's next-tick callbacks until the test runs them. */
class ManualTick {
  private readonly queue: (() => void)[] = [];
  readonly schedule = (callback: () => void): void => { this.queue.push(callback); };
  get pending(): number { return this.queue.length; }
  flush(): void { this.queue.splice(0).forEach(callback => callback()); }
}
let tick: ManualTick;
const manager = () => new (InternalTabViewManager as any)({ chatViewRepainter: new ChatViewRepainter(tick.schedule) }) as any;
/** The view's attach, bounds, repaint and visibility calls from its latest attach onward, in call order. */
const paintTimeline = (owner: any, view: any): string[] => {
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
const visibilitySignals = (view: any, visible: boolean) => view.webContents.send.mock.calls
  .filter((call: any[]) => call[0] === 'internal-tab-view:visibility' && call[1] === visible).length;

describe('InternalTabViewManager · startup-restored tab reveal', () => {
  let info: ReturnType<typeof vi.spyOn>;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(LAUNCH);
    tick = new ManualTick();
    info = vi.spyOn(Logging.sulla, 'info').mockImplementation(() => undefined as any);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    info.mockRestore();
    warn.mockRestore();
    vi.useRealTimers();
  });

  const tabOpenLines = () => info.mock.calls
    .map(([line]: any[]) => String(line))
    .filter((line: string) => line.startsWith('[TabOpen]'))
    .map((line: string) => JSON.parse(line.slice('[TabOpen] '.length)));

  // CAUSE PROOF (fails on 663802c6): the shell withholds chrome-ready until backends are ready
  // (systemReady at +21.5 s on Jonathon's Mac). The manager's only safety net was 5 minutes,
  // so the restored chat sat loaded-but-detached past the 15 s [TabOpen] window.
  it('attaches a restored chat tab within 3 s of shell start while backends are still starting and no reveal signal arrives', () => {
    // risk: blank chat pane at launch (Jonathon 2026-12-15)
    const owner = ownerWindow(501);
    const instance = manager();
    instance.activate(owner, CHAT.id, 'main', BOUNDS, CHAT, LAUNCH);
    const view = instance.tabs.get(CHAT.id).view;

    vi.advanceTimersByTime(444);
    view.webContents.listeners['did-finish-load']();
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();

    vi.advanceTimersByTime(3_000 - 444);
    expect(instance.tabs.get(CHAT.id).attached).toBe(true);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(view);
    // Loaded while detached: nudged bounds now, true bounds + repaint on the next tick.
    tick.flush();
    expect(paintTimeline(owner, view)).toEqual(['attach', 'bounds:799', 'bounds:800', 'invalidate', 'visible:true']);

    vi.advanceTimersByTime(15_000);
    const [line] = tabOpenLines().filter(entry => entry.tabId === CHAT.id);
    expect(line).toBeDefined();
    expect(line.marks.attached).toBeDefined();
    expect(line.deltasMs.attached).toBeLessThanOrEqual(3_000);
  });

  it('attaches the restored chat as soon as the painted shell signals, without waiting for backends, and repaints it', () => {
    // risk: blank chat pane at launch; chat view laid out while detached never repaints
    const owner = ownerWindow(502);
    const instance = manager();
    instance.activate(owner, CHAT.id, 'main', BOUNDS, CHAT, LAUNCH);
    const view = instance.tabs.get(CHAT.id).view;
    view.webContents.listeners['did-finish-load']();

    vi.advanceTimersByTime(70); // shell first frame on Jonathon's Mac; backends still STARTING
    instance.markChromeReady(owner);

    expect(instance.tabs.get(CHAT.id).attached).toBe(true);
    expect(owner.contentView.addChildView).toHaveBeenCalledOnce();
    // The same-task invalidate can be a no-op before macOS embeds the surface; it waits a tick.
    expect(view.webContents.invalidate).not.toHaveBeenCalled();
    expect(tick.pending).toBe(1);
    tick.flush();
    expect(view.webContents.invalidate).toHaveBeenCalledOnce();
    expect(paintTimeline(owner, view)).toEqual(['attach', 'bounds:799', 'bounds:800', 'invalidate', 'visible:true']);
    expect(visibilitySignals(view, true)).toBeGreaterThanOrEqual(1);
    expect(instance.tabOpenTelemetry.opens.get(CHAT.id).marks.attached).toBe(LAUNCH + 70);
  });

  it('reveals at exactly the 3 s fallback when the shell never signals, and not before', () => {
    // risk: a lost shell signal leaves the window blank for 5 minutes
    const owner = ownerWindow(503);
    const instance = manager();
    instance.activate(owner, 'one', 'main', BOUNDS);

    vi.advanceTimersByTime(2_999);
    expect(owner.contentView.addChildView).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(owner.contentView.addChildView).toHaveBeenCalledOnce();
  });

  it('a tab activated after the shell signalled attaches immediately, with no timer', () => {
    // risk: regression — new chat tabs must open fast (Jonathon 2026-12-14)
    const owner = ownerWindow(504);
    const instance = manager();
    instance.markChromeReady(owner);
    instance.activate(owner, 'new-chat', 'main', BOUNDS, { mode: 'chat' });

    expect(owner.contentView.addChildView).toHaveBeenCalledWith(instance.tabs.get('new-chat').view);
    expect(instance.tabs.get('new-chat').attached).toBe(true);
  });

  describe('shell overlay (vault unlock)', () => {
    it('detaches visible tabs so the shell overlay is usable, and blocks every attach path meanwhile', () => {
      // risk: vault unlock prompt hidden under a native view — user cannot unlock
      const owner = ownerWindow(510);
      const target = ownerWindow(511);
      const instance = manager();
      instance.markChromeReady(owner);
      instance.markChromeReady(target);
      instance.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      instance.activate(owner, 'files', 'main', BOUNDS, { mode: 'files' });
      instance.activate(target, 'moving', 'main', BOUNDS, { mode: 'chat' });
      const chat = instance.tabs.get('chat');
      const files = instance.tabs.get('files');
      owner.contentView.addChildView.mockClear();

      instance.setShellOverlay(owner, true);
      expect(owner.contentView.removeChildView).toHaveBeenCalledWith(chat.view);
      expect(owner.contentView.removeChildView).toHaveBeenCalledWith(files.view);
      expect(chat.attached).toBe(false);
      expect(files.attached).toBe(false);

      instance.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      instance.activate(owner, 'late', 'main', BOUNDS, { mode: 'chat' });
      instance.setVisible(owner, 'files', false);
      instance.setVisible(owner, 'files', true);
      instance.moveToWindow('moving', owner);
      instance.markChromeReady(owner);
      vi.advanceTimersByTime(10_000);

      expect(owner.contentView.addChildView).not.toHaveBeenCalled();
      for (const id of ['chat', 'files', 'late', 'moving']) expect(instance.tabs.get(id).attached).toBe(false);
    });

    it('reattaches every visible healthy tab when the overlay clears and repaints chat views', () => {
      // risk: chat stays blank after the vault unlocks
      const owner = ownerWindow(512);
      const instance = manager();
      instance.markChromeReady(owner);
      instance.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      instance.activate(owner, 'hidden', 'main', BOUNDS, { mode: 'chat' });
      instance.activate(owner, 'crashed', 'main', BOUNDS, { mode: 'chat' });
      const chat = instance.tabs.get('chat');
      chat.view.webContents.listeners['did-finish-load']();
      instance.setVisible(owner, 'hidden', false);
      instance.tabs.get('crashed').view.webContents.listeners['render-process-gone']();
      const invalidatesBefore = chat.view.webContents.invalidate.mock.calls.length;

      instance.setShellOverlay(owner, true);
      owner.contentView.addChildView.mockClear();
      chat.view.webContents.send.mockClear();
      instance.setShellOverlay(owner, false);

      expect(owner.contentView.addChildView.mock.calls.map(([view]: any[]) => view)).toEqual([chat.view]);
      expect(chat.attached).toBe(true);
      expect(instance.tabs.get('hidden').attached).toBe(false);
      expect(instance.tabs.get('crashed').attached).toBe(false);
      expect(chat.view.webContents.invalidate.mock.calls.length).toBe(invalidatesBefore);
      tick.flush();
      expect(chat.view.webContents.invalidate.mock.calls.length).toBe(invalidatesBefore + 1);
      expect(paintTimeline(owner, chat.view)).toEqual(['attach', 'bounds:799', 'bounds:800', 'invalidate', 'visible:true']);
      expect(visibilitySignals(chat.view, true)).toBeGreaterThanOrEqual(1);
    });

    it('is idempotent in both directions', () => {
      // risk: double attach/detach churn flickers or stacks native views
      const owner = ownerWindow(513);
      const instance = manager();
      instance.markChromeReady(owner);
      instance.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      owner.contentView.addChildView.mockClear();

      instance.setShellOverlay(owner, true);
      instance.setShellOverlay(owner, true);
      expect(owner.contentView.removeChildView).toHaveBeenCalledOnce();

      instance.setShellOverlay(owner, false);
      instance.setShellOverlay(owner, false);
      expect(owner.contentView.addChildView).toHaveBeenCalledOnce();
    });

    it('only affects the window that raised it', () => {
      // risk: a vault prompt in one window blanks chats in another
      const first = ownerWindow(514);
      const second = ownerWindow(515);
      const instance = manager();
      instance.markChromeReady(first);
      instance.markChromeReady(second);
      instance.activate(first, 'a', 'main', BOUNDS, { mode: 'chat' });
      instance.activate(second, 'b', 'main', BOUNDS, { mode: 'chat' });

      instance.setShellOverlay(first, true);

      expect(instance.tabs.get('a').attached).toBe(false);
      expect(instance.tabs.get('b').attached).toBe(true);
      expect(second.contentView.removeChildView).not.toHaveBeenCalled();
    });

    it('the 3 s fallback respects an active overlay and the tab shows by itself once it clears', () => {
      // risk: fallback covers the vault prompt with a native view, or chat never shows after unlock
      const owner = ownerWindow(516);
      const instance = manager();
      instance.activate(owner, CHAT.id, 'main', BOUNDS, CHAT, LAUNCH);
      instance.setShellOverlay(owner, true);

      vi.advanceTimersByTime(3_000);
      expect(owner.contentView.addChildView).not.toHaveBeenCalled();

      instance.setShellOverlay(owner, false);
      expect(instance.tabs.get(CHAT.id).attached).toBe(true);
    });

    it('a restored chat attached after the overlay clears still records `attached` on its [TabOpen] line', () => {
      // risk: launch telemetry reports timeout/blank when the chat actually showed after unlock
      const owner = ownerWindow(517);
      const instance = manager();
      instance.activate(owner, CHAT.id, 'main', BOUNDS, CHAT, LAUNCH);
      instance.setShellOverlay(owner, true);
      vi.advanceTimersByTime(70);
      instance.markChromeReady(owner);
      vi.advanceTimersByTime(1_930);
      instance.setShellOverlay(owner, false);

      vi.advanceTimersByTime(15_000);
      const [line] = tabOpenLines().filter(entry => entry.tabId === CHAT.id);
      expect(line.marks.attached).toBe(LAUNCH + 2_000);
    });

    it('is cleared when its window closes', () => {
      // risk: stale overlay state keeps a reused window id blank forever
      const owner = ownerWindow(518);
      const instance = manager();
      instance.markChromeReady(owner);
      instance.activate(owner, 'chat', 'main', BOUNDS, { mode: 'chat' });
      instance.setShellOverlay(owner, true);
      owner.close();

      const reopened = ownerWindow(518);
      instance.markChromeReady(reopened);
      instance.activate(reopened, 'chat-2', 'main', BOUNDS, { mode: 'chat' });
      expect(reopened.contentView.addChildView).toHaveBeenCalledWith(instance.tabs.get('chat-2').view);
    });
  });
});
