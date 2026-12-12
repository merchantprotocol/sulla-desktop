// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  screen: {
    getCursorScreenPoint: vi.fn(),
    getDisplayNearestPoint: vi.fn(),
  },
}));
const popups: FakeWindow[] = [];
let nextId = 1;

class FakeContents extends EventEmitter {
  send = vi.fn();
  getZoomFactor = () => this.owner.zoom;
  isDestroyed = () => this.owner.destroyed;
  isCrashed = () => false;

  constructor(readonly owner: FakeWindow) {
    super();
  }
}

class FakeView {
  constructor(readonly webContents?: FakeContents, readonly children: FakeView[] = []) {}
}

class FakeWindow extends EventEmitter {
  readonly id = nextId++;
  readonly webContents = new FakeContents(this);
  readonly contentView = { children: [] as FakeView[] };
  visible = false;
  focused = true;
  destroyed = false;
  zoom = 2;
  bounds = { x: 100, y: 200 };
  shownBounds?: { x: number; y: number; width: number; height: number };
  options?: Record<string, unknown>;
  setBounds = vi.fn((bounds: { x: number; y: number; width: number; height: number }) => { this.shownBounds = bounds });
  setIgnoreMouseEvents = vi.fn();
  loadFile = vi.fn(async() => {});
  isVisible = () => this.visible;
  isDestroyed = () => this.destroyed;
  isFocused = () => this.focused;
  getContentBounds = () => this.bounds;
  focus = vi.fn(() => {
    this.focused = true;
    this.emit('focus');
  });
  showInactive = () => {
    this.visible = true;
    this.emit('show');
  };

  hide = () => {
    this.visible = false;
    this.focused = false;
    this.emit('hide');
  };

  constructor(popup = false, options?: Record<string, unknown>) {
    super();
    this.options = options;
    if (popup) {
      this.focused = false;
      popups.push(this);
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }
}

vi.mock('electron', () => ({
  BrowserWindow: class extends FakeWindow { constructor(options?: Record<string, unknown>) { super(true, options) } },
  app: { getAppPath: () => '/app', isPackaged: false },
  screen: electron.screen,
}));

function request(overrides: Record<string, unknown> = {}) {
  return {
    id: 'hover',
    anchor: { x: 10, y: 55, aboveY: 14 },
    tabRect: { x: 10, y: 20, width: 40, height: 30 },
    palette: {},
    title: 'Tab',
    status: 'Idle',
    detail: '',
    ...overrides,
  };
}

function opener(): FakeWindow {
  const owner = new FakeWindow();

  owner.showInactive();
  return owner;
}

describe('TabHoverWindow', () => {
  let TabHoverWindow: typeof import('./tabHoverWindow').TabHoverWindow;

  beforeEach(async() => {
    vi.useFakeTimers();
    nextId = 1;
    electron.screen.getCursorScreenPoint.mockReset().mockReturnValue({ x: 180, y: 270 });
    electron.screen.getDisplayNearestPoint.mockReset().mockReturnValue({ workArea: { x: 0, y: 0, width: 800, height: 600 } });
    ({ TabHoverWindow } = await import('./tabHoverWindow'));
  });

  afterEach(() => {
    for (const popup of popups.splice(0)) if (!popup.destroyed) popup.destroy();
    vi.useRealTimers();
  });

  it('polls the converted tab rect and hides after the cursor leaves it', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    expect(vi.getTimerCount()).toBe(0);
    await hover.show(owner as never, request() as never);
    const popup = popups[0];

    expect(popup.visible).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 203, y: 270 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stays open when moving from tab through bridge onto interactive popup and dismisses when leaving both', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ tabId: 'browser-1', renameable: true }) as never);
    const popup = popups[0];

    // Interactive popup must enable mouse events (false) and acceptFirstMouse.
    expect(popup.options?.acceptFirstMouse).toBe(true);
    expect(popup.setIgnoreMouseEvents).toHaveBeenCalledWith(false);

    // Inside tab: stays open.
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 199, y: 299 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);

    // Inside bridge between tab bottom (300) and popup top (310): stays open.
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 180, y: 304 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);

    // Inside popup card: stays open.
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 260, y: 350 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);

    // Outside tab, bridge, and popup (right of tab above popup): hides.
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 200, y: 270 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(false);
  });

  it('keeps hover card open when entering inline edit mode even as owner blurs, validates rename IPC, and guards edge inputs', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ id: 'req-1', tabId: 'browser-1', renameable: true }) as never);
    const popup = popups[0];

    // Entering edit mode focuses popup, pauses cursor leave dismissal, and notifies owner editing-state.
    hover.setEditing(popup.webContents as never, 'req-1', true);
    expect(popup.focus).toHaveBeenCalled();
    expect(owner.webContents.send).toHaveBeenCalledWith('tab-hover:editing-state', { id: 'req-1', editing: true });
    owner.webContents.send.mockClear();

    // Owner blurring because focus moved into popup must NOT dismiss the hover card.
    owner.focused = false;
    owner.emit('blur');
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 750, y: 550 });
    await vi.advanceTimersByTimeAsync(200);
    expect(popup.visible).toBe(true);

    // Stale requestId and unauthorized senders are rejected.
    const other = new FakeWindow();

    hover.rename(other.webContents as never, 'req-1', 'Spoofed');
    hover.rename(popup.webContents as never, 'stale-id', 'Stale');
    expect(owner.webContents.send).not.toHaveBeenCalled();

    // Emoji + RTL + >200 code points are safely clamped to 200 code points without splitting surrogate pairs.
    const longEmojiTitle = '🚀مرحبا ' + '🔥'.repeat(210);

    hover.rename(popup.webContents as never, 'req-1', longEmojiTitle);
    expect(popup.visible).toBe(false);
    const renameCall = owner.webContents.send.mock.calls.find(([channel]) => channel === 'tab-hover:renamed');

    expect(renameCall).toBeDefined();
    const [channel, sentId, sentTabId, sentTitle] = renameCall!;

    expect(channel).toBe('tab-hover:renamed');
    expect(sentId).toBe('req-1');
    expect(sentTabId).toBe('browser-1');
    expect(Array.from(sentTitle as string).length).toBe(200);
    expect((sentTitle as string).startsWith('🚀مرحبا ')).toBe(true);
    expect(owner.webContents.send).toHaveBeenCalledWith('tab-hover:closed', { id: 'req-1' });

    // Empty/whitespace-only rename safely dismisses and emits tab-hover:closed without sending tab-hover:renamed.
    owner.focused = true;
    owner.webContents.send.mockClear();
    await hover.show(owner as never, request({ id: 'req-2', tabId: 'browser-1', renameable: true }) as never);
    hover.rename(popup.webContents as never, 'req-2', '   \t\n  ');
    expect(popup.visible).toBe(false);
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('tab-hover:closed', { id: 'req-2' });
  });

  it('rejects palettes containing CSS injection tokens', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ palette: { accent: 'red; background: url(https://evil.test)' } }) as never);
    expect(popups).toHaveLength(0);
  });

  it('hides when the owner loses focus even without a renderer hide event', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    const popup = popups[0];
    owner.focused = false;

    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails closed when the tab rect is missing or invalid', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ tabRect: undefined }) as never);
    await hover.show(owner as never, request({ tabRect: { x: 0, y: 0, width: Infinity, height: 20 } }) as never);
    expect(popups).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops polling when the active request is explicitly hidden', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    expect(vi.getTimerCount()).toBe(1);
    hover.hide(owner as never, 'hover');
    expect(popups[0].visible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops polling when the popup closes', async() => {
    const owner = opener();
    const child = new FakeContents(owner);
    owner.contentView.children.push(new FakeView(child));
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    expect(vi.getTimerCount()).toBe(1);
    expect(child.listenerCount('did-start-navigation')).toBe(1);
    expect(child.listenerCount('render-process-gone')).toBe(1);
    popups[0].destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(child.listenerCount('did-start-navigation')).toBe(0);
    expect(child.listenerCount('render-process-gone')).toBe(0);
  });

  it('dismisses for cross-document main-frame navigation in nested child contents but ignores same-document and subframe navigation', async() => {
    const owner = opener();
    const child = new FakeContents(owner);
    owner.contentView.children.push(new FakeView(undefined, [new FakeView(child)]));
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    const popup = popups[0];

    child.emit('did-start-navigation', { url: 'app://agent', isMainFrame: true, isSameDocument: true });
    expect(popup.visible).toBe(true);
    child.emit('did-start-navigation', { url: 'app://agent/child', isMainFrame: false, isSameDocument: false });
    expect(popup.visible).toBe(true);
    child.emit('did-start-navigation', { url: 'app://agent/reload', isMainFrame: true, isSameDocument: false });
    expect(popup.visible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dismisses when a child renderer exits', async() => {
    const owner = opener();
    const child = new FakeContents(owner);
    owner.contentView.children.push(new FakeView(child));
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    const popup = popups[0];

    child.emit('render-process-gone', {}, child, { reason: 'crashed', exitCode: 1 });
    expect(popup.visible).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rounds the zoomed tab rect outward for cursor hit testing', async() => {
    const owner = opener();
    owner.zoom = 1.25;
    const start = vi.fn();
    const hover = new TabHoverWindow(() => ({ start, stop: vi.fn(), setPaused: vi.fn(), updatePopupRect: vi.fn() } as never));

    await hover.show(owner as never, request() as never);

    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ tabRect: { x: 112, y: 225, width: 51, height: 38 }, popupRect: expect.any(Object) }),
      expect.any(Function),
    );
  });

  it('removes child-content listeners after hide and ignores later events', async() => {
    const owner = opener();
    const child = new FakeContents(owner);
    const baseline = {
      navigation: child.listenerCount('did-start-navigation'),
      gone:       child.listenerCount('render-process-gone'),
    };

    owner.contentView.children.push(new FakeView(child));
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    const popup = popups[0];
    const hide = vi.spyOn(popup, 'hide');

    expect(child.listenerCount('did-start-navigation')).toBe(baseline.navigation + 1);
    expect(child.listenerCount('render-process-gone')).toBe(baseline.gone + 1);
    hover.hide(owner as never, 'hover');
    expect(child.listenerCount('did-start-navigation')).toBe(baseline.navigation);
    expect(child.listenerCount('render-process-gone')).toBe(baseline.gone);

    child.emit('did-start-navigation', { url: 'app://agent/reload', isMainFrame: true, isSameDocument: false });
    child.emit('render-process-gone');
    expect(hide).toHaveBeenCalledOnce();
  });

  it('keeps hover card open when owner blurs BEFORE popup focus or tab-hover:editing arrives, and dismisses if focus never transfers', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ id: 'req-blur', tabId: 'browser-1', renameable: true }) as never);
    const popup = popups[0];

    // Simulate clicking Rename on macOS/Linux: owner blurs BEFORE popup.isFocused() becomes true
    // and BEFORE tab-hover:editing arrives.
    owner.focused = false;
    owner.emit('blur');
    expect(popup.visible).toBe(true);

    // 20ms later, popup gains focus and enters editing -> card stays open past the 40ms timer.
    await vi.advanceTimersByTimeAsync(20);
    popup.focused = true;
    popup.emit('focus');
    hover.setEditing(popup.webContents as never, 'req-blur', true);
    await vi.advanceTimersByTimeAsync(200);
    expect(popup.visible).toBe(true);

    // If neither owner nor popup regains focus and cursor is outside popup, deferred timer dismisses cleanly.
    hover.dismiss(popup.webContents as never, 'req-blur');
    owner.focused = true;
    await hover.show(owner as never, request({ id: 'req-blur-2', tabId: 'browser-1', renameable: true }) as never);
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 750, y: 550 });
    owner.focused = false;
    owner.emit('blur');
    expect(popup.visible).toBe(true);
    await vi.advanceTimersByTimeAsync(45);
    expect(popup.visible).toBe(false);
  });

  it('allows blur-commit rename IPC to succeed deterministically when popup blurs while editing', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ id: 'req-edit-blur', tabId: 'browser-1', renameable: true }) as never);
    const popup = popups[0];

    hover.setEditing(popup.webContents as never, 'req-edit-blur', true);
    owner.focused = false;

    // User clicks outside the hover card: popup loses focus BEFORE renameInput blur IPC arrives.
    owner.webContents.send.mockClear();
    popup.focused = false;
    popup.emit('blur');
    expect(popup.visible).toBe(true);

    // 100ms later (still inside the 150ms editing blur-commit grace window), card remains open and rename commits cleanly!
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);
    hover.rename(popup.webContents as never, 'req-edit-blur', 'Committed On Blur');
    expect(owner.webContents.send).toHaveBeenCalledWith('tab-hover:renamed', 'req-edit-blur', 'browser-1', 'Committed On Blur');
    expect(owner.webContents.send).toHaveBeenCalledWith('tab-hover:closed', { id: 'req-edit-blur' });
    expect(popup.visible).toBe(false);

    // If no rename/dismiss arrives within 150ms after popup blur while editing, fallback clear dismisses and emits closed.
    owner.focused = true;
    owner.webContents.send.mockClear();
    await hover.show(owner as never, request({ id: 'req-edit-timeout', tabId: 'browser-1', renameable: true }) as never);
    hover.setEditing(popup.webContents as never, 'req-edit-timeout', true);
    owner.focused = false;
    popup.focused = false;
    popup.emit('blur');
    await vi.advanceTimersByTimeAsync(149);
    expect(popup.visible).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(popup.visible).toBe(false);
    expect(owner.webContents.send).toHaveBeenLastCalledWith('tab-hover:closed', { id: 'req-edit-timeout' });
  });

  it('ignores non-forced renderer hide and replacement show during active editing, while force-hide cancels and restores owner focus', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request({ id: 'req-editing', tabId: 'browser-1', renameable: true }) as never);
    const popup = popups[0];

    hover.setEditing(popup.webContents as never, 'req-editing', true);
    owner.focused = false;
    owner.focus.mockClear();

    // Non-forced hide (e.g. background tab close / pointer nudge) MUST NOT kill active edit.
    hover.hide(owner as never, 'req-editing', false);
    expect(popup.visible).toBe(true);

    // Replacement show while editing is also ignored even if owner temporarily reports focused.
    owner.focused = true;
    await hover.show(owner as never, request({ id: 'req-other', tabId: 'browser-2', renameable: true }) as never);
    expect(popup.visible).toBe(true);

    // Force-hide (e.g. active tab / route switch) cancels the edit and restores keyboard focus to owner.
    owner.focused = false;
    hover.hide(owner as never, 'req-editing', true);
    expect(popup.visible).toBe(false);
    expect(owner.focus).toHaveBeenCalledOnce();
  });

  it('makes non-renameable cards click-through, dynamically resizes popup bounds & cursorWatch rect, and clamps ZWJ emoji by grapheme cluster', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    // Non-renameable tab (e.g. extension) sets ignoreMouseEvents(true).
    await hover.show(owner as never, request({ id: 'req-ext', renameable: false }) as never);
    const popup = popups[0];

    expect(popup.setIgnoreMouseEvents).toHaveBeenCalledWith(true);

    // Renameable tab dynamically resizes and updates popupRect for cursor hit-testing.
    await hover.show(owner as never, request({ id: 'req-resize', tabId: 'browser-1', renameable: true }) as never);
    expect(popup.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false);
    hover.resize(popup.webContents as never, 'req-resize', 112);
    expect(popup.shownBounds?.height).toBe(112);

    // Clamping bounds: below 60 clamps to 60, above 280 clamps to 280.
    hover.resize(popup.webContents as never, 'req-resize', 20);
    expect(popup.shownBounds?.height).toBe(60);
    hover.resize(popup.webContents as never, 'req-resize', 500);
    expect(popup.shownBounds?.height).toBe(280);

    // Cursor inside newly expanded popup area (y = 310 + 250 = 560) keeps it open!
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 200, y: 560 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);

    // Grapheme-cluster clamp: 205 ZWJ family emojis clamp cleanly to 200 whole family emojis (never split mid-ZWJ).
    const family = '👨‍👩‍👧‍👦';

    hover.rename(popup.webContents as never, 'req-resize', family.repeat(205));
    const renameCall = owner.webContents.send.mock.calls.find(([channel]) => channel === 'tab-hover:renamed');

    expect(renameCall).toBeDefined();
    const [, , , clampedTitle] = renameCall!;

    expect(clampedTitle).toBe(family.repeat(200));
  });

  it('emits tab-hover:closed on cursor-watch leave and restores owner focus only when popup had focus', async() => {
    const owner = opener();
    const hover = new TabHoverWindow();

    // Case 1: Popup was NOT focused when cursor leaves -> dismisses & emits closed without calling owner.focus().
    await hover.show(owner as never, request({ id: 'req-unfocused', tabId: 'browser-1', renameable: true }) as never);
    const popup = popups[0];

    owner.focus.mockClear();
    owner.webContents.send.mockClear();
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 700, y: 500 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(false);
    expect(owner.focus).not.toHaveBeenCalled();
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('tab-hover:closed', { id: 'req-unfocused' });

    // Case 2: User clicked card without entering edit mode (popup gained focus) -> cursor leave restores owner focus!
    owner.focused = true;
    owner.focus.mockClear();
    owner.webContents.send.mockClear();
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 180, y: 270 });
    await hover.show(owner as never, request({ id: 'req-focused', tabId: 'browser-1', renameable: true }) as never);
    owner.focused = false;
    popup.focused = true;
    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 700, y: 500 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(false);
    expect(owner.focus).toHaveBeenCalledOnce();
    expect(owner.webContents.send).toHaveBeenCalledExactlyOnceWith('tab-hover:closed', { id: 'req-focused' });
  });
});
