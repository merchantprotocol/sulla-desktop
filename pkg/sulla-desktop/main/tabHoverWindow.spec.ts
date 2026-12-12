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
    this.emit('hide');
  };

  constructor(popup = false) {
    super();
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
  BrowserWindow: class extends FakeWindow { constructor() { super(true) } },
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

    // Interactive popup must NOT ignore mouse events.
    expect(popup.setIgnoreMouseEvents).not.toHaveBeenCalled();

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

    // Entering edit mode focuses popup and pauses cursor leave dismissal.
    hover.setEditing(popup.webContents as never, 'req-1', true);
    expect(popup.focus).toHaveBeenCalled();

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
    expect(owner.webContents.send).toHaveBeenCalledOnce();
    const [channel, sentId, sentTabId, sentTitle] = owner.webContents.send.mock.calls[0];

    expect(channel).toBe('tab-hover:renamed');
    expect(sentId).toBe('req-1');
    expect(sentTabId).toBe('browser-1');
    expect(Array.from(sentTitle as string).length).toBe(200);
    expect((sentTitle as string).startsWith('🚀مرحبا ')).toBe(true);

    // Empty/whitespace-only rename safely dismisses without sending tab-hover:renamed.
    owner.focused = true;
    owner.webContents.send.mockClear();
    await hover.show(owner as never, request({ id: 'req-2', tabId: 'browser-1', renameable: true }) as never);
    hover.rename(popup.webContents as never, 'req-2', '   \t\n  ');
    expect(popup.visible).toBe(false);
    expect(owner.webContents.send).not.toHaveBeenCalled();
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
    const hover = new TabHoverWindow(() => ({ start, stop: vi.fn(), setPaused: vi.fn() } as never));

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
});
