// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ChatViewSurfaceRefresher } from './ChatViewSurfaceRefresher';

/** Records timers so each 16 ms step of the nudge is driven explicitly. */
class StepClock {
  private timers = new Map<number, { at: number; callback: () => void }>();
  private now = 0;
  private next = 1;
  setTimeout = (callback: () => void, delayMs: number) => {
    const handle = this.next++;
    this.timers.set(handle, { at: this.now + delayMs, callback });
    return handle;
  };

  clearTimeout = (handle: unknown) => { this.timers.delete(handle as number) };
  get pending() { return this.timers.size }
  advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
  }
}

const surface = () => {
  let destroyed = false;
  return {
    setBounds:   vi.fn(),
    webContents: { isDestroyed: () => destroyed },
    destroy:     () => { destroyed = true },
  };
};
const BOUNDS = { x: 72, y: 40, width: 1000, height: 700 };

// Story S1/S2: a new or woken chat view gets a real resize so macOS re-embeds its surface
// Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
describe('ChatViewSurfaceRefresher', () => {
  // Catches: no resize (same-size setBounds does not allocate a new surface) or no restore
  it('shrinks the view by one pixel on one tick and restores the live bounds on the next', () => {
    // risk: business logic — stale black surface
    const clock = new StepClock();
    const view = surface();
    let live = BOUNDS;
    new ChatViewSurfaceRefresher(clock).refresh(view, () => live);

    clock.advance(15);
    expect(view.setBounds).not.toHaveBeenCalled();
    clock.advance(1);
    expect(view.setBounds).toHaveBeenLastCalledWith({ ...BOUNDS, height: 699 });
    live = { ...BOUNDS, width: 1100 }; // the shell resized between the steps
    clock.advance(16);
    expect(view.setBounds.mock.calls).toEqual([[{ ...BOUNDS, height: 699 }], [{ ...BOUNDS, width: 1100 }]]);
    expect(clock.pending).toBe(0);
  });

  it('grows a 1px-tall view instead of shrinking it to zero', () => {
    // risk: business logic — never size a view to 0
    const clock = new StepClock();
    const view = surface();
    new ChatViewSurfaceRefresher(clock).refresh(view, () => ({ ...BOUNDS, height: 1 }));
    clock.advance(16);
    expect(view.setBounds).toHaveBeenLastCalledWith({ ...BOUNDS, height: 2 });
  });

  // Catches: a hidden/released/zero-size view being resized (and shown) by a stale nudge
  it.each([
    ['the view is no longer presented', () => null],
    ['the bounds are zero', () => ({ ...BOUNDS, width: 0 })],
  ])('abandons the nudge before shrinking when %s', (_name, bounds) => {
    // risk: business logic — stale nudge on a hidden view
    const clock = new StepClock();
    const view = surface();
    new ChatViewSurfaceRefresher(clock).refresh(view, bounds);
    clock.advance(100);
    expect(view.setBounds).not.toHaveBeenCalled();
    expect(clock.pending).toBe(0);
  });

  it('does not restore when the view stops being presented between the steps', () => {
    // risk: business logic — hidden mid-nudge
    const clock = new StepClock();
    const view = surface();
    let live: typeof BOUNDS | null = BOUNDS;
    new ChatViewSurfaceRefresher(clock).refresh(view, () => live);
    clock.advance(16);
    live = null;
    clock.advance(16);
    expect(view.setBounds).toHaveBeenCalledOnce();
  });

  it('does not restore a view destroyed or collapsed to zero between the steps', () => {
    // risk: business logic — released renderer / zero-size view between shrink and restore
    const clock = new StepClock();
    const destroyed = surface();
    new ChatViewSurfaceRefresher(clock).refresh(destroyed, () => BOUNDS);
    clock.advance(16);
    destroyed.destroy();
    clock.advance(16);
    expect(destroyed.setBounds).toHaveBeenCalledOnce();

    const collapsed = surface();
    let live = BOUNDS;
    new ChatViewSurfaceRefresher(clock).refresh(collapsed, () => live);
    clock.advance(16);
    live = { ...BOUNDS, height: 0 };
    clock.advance(16);
    expect(collapsed.setBounds).toHaveBeenCalledOnce();
  });

  it('never touches a destroyed view', () => {
    // risk: business logic — released renderer
    const clock = new StepClock();
    const view = surface();
    new ChatViewSurfaceRefresher(clock).refresh(view, () => BOUNDS);
    view.destroy();
    clock.advance(100);
    expect(view.setBounds).not.toHaveBeenCalled();
  });

  // Catches: overlapping nudges leaving the view at height-1, or cancel not stopping a pending step
  it('a newer refresh replaces an unfinished one and cancel drops it', () => {
    // risk: business logic — view left 1px short
    const clock = new StepClock();
    const view = surface();
    const refresher = new ChatViewSurfaceRefresher(clock);
    refresher.refresh(view, () => BOUNDS);
    clock.advance(16);
    refresher.refresh(view, () => BOUNDS);
    expect(clock.pending).toBe(1);
    clock.advance(32);
    expect(view.setBounds.mock.calls.map(([bounds]) => bounds.height)).toEqual([699, 699, 700]);

    view.setBounds.mockClear();
    refresher.refresh(view, () => BOUNDS);
    clock.advance(16);
    refresher.cancel(view);
    clock.advance(100);
    expect(view.setBounds.mock.calls.map(([bounds]) => bounds.height)).toEqual([699]);
    expect(clock.pending).toBe(0);
  });
});
