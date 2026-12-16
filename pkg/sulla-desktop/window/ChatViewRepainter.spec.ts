// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts, not a blank pane
// Asked: 2026-12-15 ("the chat you had open shows as soon as Sulla starts") and
//        2026-12-14 ("new chat tabs open fast and show the chat")
// Catches: a chat view attached after it loaded keeping stale/blank pixels, a hidden or destroyed
//          view being painted, or a view left at the off-by-one nudge width.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatViewRepainter, type ChatViewRepaintRequest } from './ChatViewRepainter';

/** Holds next-tick callbacks until the test runs them. */
class ManualTick {
  private readonly queue: (() => void)[] = [];
  readonly schedule = (callback: () => void): void => { this.queue.push(callback); };
  get pending(): number { return this.queue.length; }
  flush(): void { this.queue.splice(0).forEach(callback => callback()); }
}

/** A WebContentsView double that records bounds, repaint and visibility calls in one ordered log. */
class FakeChatView {
  readonly log: string[] = [];
  destroyed = false;
  readonly setBounds = vi.fn((bounds: { width: number }) => { this.log.push(`bounds:${ bounds.width }`); });
  readonly webContents = {
    invalidate:  vi.fn(() => { this.log.push('invalidate'); }),
    send:        vi.fn((channel: string, visible: unknown) => { this.log.push(`${ channel }:${ visible }`); }),
    isDestroyed: () => this.destroyed,
  };
}

const VISIBLE = `${ ChatViewRepainter.VISIBILITY_CHANNEL }:true`;

describe('ChatViewRepainter', () => {
  let tick: ManualTick;
  let repainter: ChatViewRepainter;
  let view: FakeChatView;
  let bounds: { x: number; y: number; width: number; height: number };
  let shown: boolean;
  const request = (): ChatViewRepaintRequest => ({ view: view as any, bounds: () => bounds, isShown: () => shown });

  beforeEach(() => {
    tick = new ManualTick();
    repainter = new ChatViewRepainter(tick.schedule);
    view = new FakeChatView();
    bounds = { x: 0, y: 40, width: 800, height: 600 };
    shown = true;
  });

  it('nudges the bounds now, then restores true bounds and repaints on the next tick', () => {
    // risk: restored chat shows a blank pane at launch (same-task invalidate is a no-op)
    repainter.attachedAfterLoad(request());

    expect(view.log).toEqual(['bounds:799']);
    expect(tick.pending).toBe(1);
    tick.flush();
    expect(view.log).toEqual(['bounds:799', 'bounds:800', 'invalidate', VISIBLE]);
    expect(view.setBounds).toHaveBeenLastCalledWith(bounds);
  });

  it('reads the live bounds when the deferred step runs', () => {
    // risk: a resize between attach and the next tick leaves the chat at the stale size
    repainter.attachedAfterLoad(request());
    bounds = { x: 0, y: 40, width: 1024, height: 700 };
    tick.flush();

    expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 40, width: 1024, height: 700 });
  });

  it('skips the repaint when the tab is no longer shown, but still restores the true bounds', () => {
    // risk: a hidden tab is told it is visible; or a view keeps the off-by-one width forever
    repainter.attachedAfterLoad(request());
    shown = false;
    tick.flush();

    expect(view.log).toEqual(['bounds:799', 'bounds:800']);
    expect(view.webContents.invalidate).not.toHaveBeenCalled();
    expect(view.webContents.send).not.toHaveBeenCalled();
  });

  it('does nothing on the next tick when the view was destroyed meanwhile', () => {
    // risk: crash calling into a destroyed webContents after the tab closed
    repainter.attachedAfterLoad(request());
    view.destroyed = true;
    tick.flush();

    expect(view.log).toEqual(['bounds:799']);
  });

  it.each([
    [1, 'bounds:2'],
    [0, 'bounds:1'],
  ])('nudges a width of %i up instead of down so the nudge is a real change', (width, nudged) => {
    // risk: a zero/one-px view gets no real resize, so macOS composites nothing
    bounds = { ...bounds, width };
    repainter.attachedAfterLoad(request());
    tick.flush();

    expect(view.log).toEqual([nudged, `bounds:${ width }`, 'invalidate', VISIBLE]);
  });

  it('loadedWhileAttached repaints synchronously with no tick and no bounds change', () => {
    // risk: a chat opened fast (attached before load) waits or never repaints (Jonathon 2026-12-14)
    repainter.loadedWhileAttached(view as any);

    expect(view.log).toEqual(['invalidate', VISIBLE]);
    expect(tick.pending).toBe(0);
  });

  it('loadedWhileAttached ignores a destroyed view', () => {
    // risk: crash repainting a closed tab
    view.destroyed = true;
    repainter.loadedWhileAttached(view as any);

    expect(view.log).toEqual([]);
  });

  it('defaults to setImmediate for the next tick', async() => {
    // risk: production repainter never fires (no scheduler) and every late attach stays blank
    const real = new ChatViewRepainter();
    real.attachedAfterLoad(request());
    expect(view.log).toEqual(['bounds:799']);

    await new Promise(resolve => setImmediate(resolve));
    expect(view.log).toEqual(['bounds:799', 'bounds:800', 'invalidate', VISIBLE]);
  });
});
