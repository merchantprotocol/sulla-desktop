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
    if (popup) popups.push(this);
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

  it.each([
    { x: 200, y: 270 },
    { x: 180, y: 300 },
  ])('hides when the cursor reaches the first pixel past the right or bottom edge ($x, $y)', async(cursor) => {
    const owner = opener();
    const hover = new TabHoverWindow();

    await hover.show(owner as never, request() as never);
    const popup = popups[0];

    electron.screen.getCursorScreenPoint.mockReturnValue({ x: 199, y: 299 });
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(true);

    electron.screen.getCursorScreenPoint.mockReturnValue(cursor);
    await vi.advanceTimersByTimeAsync(100);
    expect(popup.visible).toBe(false);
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
    const hover = new TabHoverWindow(() => ({ start, stop: vi.fn() } as never));

    await hover.show(owner as never, request() as never);

    expect(start).toHaveBeenCalledWith({ x: 112, y: 225, width: 51, height: 38 }, expect.any(Function));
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
