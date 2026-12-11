// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TabHoverCursorWatch } from './TabHoverCursorWatch';

const rect = { x: 100, y: 50, width: 60, height: 24 };

describe('TabHoverCursorWatch', () => {
  afterEach(() => vi.useRealTimers());

  it('dismisses within one polling tick when the cursor is one DIP outside the tab rect', () => {
    vi.useFakeTimers();
    let cursor = { x: 120, y: 60 };
    const onLeave = vi.fn();
    const watch = new TabHoverCursorWatch(
      () => cursor,
      {
        setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
        clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
      },
      onLeave,
    );

    watch.start(rect, () => true);
    cursor = { x: 161, y: 60 };
    vi.advanceTimersByTime(99);
    expect(onLeave).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onLeave).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the card while the cursor stays within the tab rect without flicker', () => {
    vi.useFakeTimers();
    const onLeave = vi.fn();
    const watch = new TabHoverCursorWatch(
      () => ({ x: 130, y: 60 }),
      {
        setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
        clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
      },
      onLeave,
    );

    watch.start(rect, () => true);
    vi.advanceTimersByTime(500);
    expect(onLeave).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    watch.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { cursor: { x: 160, y: 60 }, hides: true },
    { cursor: { x: 130, y: 74 }, hides: true },
    { cursor: { x: 159, y: 60 }, hides: false },
    { cursor: { x: 130, y: 73 }, hides: false },
    { cursor: { x: 100, y: 50 }, hides: false },
    { cursor: { x: 99, y: 60 }, hides: true },
    { cursor: { x: 130, y: 49 }, hides: true },
  ])('treats left/top edges as inside and right/bottom edges as outside at $cursor', ({ cursor, hides }) => {
    vi.useFakeTimers();
    const onLeave = vi.fn();
    const watch = new TabHoverCursorWatch(
      () => cursor,
      {
        setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
        clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
      },
      onLeave,
    );

    watch.start(rect, () => true);
    vi.advanceTimersByTime(100);
    expect(onLeave).toHaveBeenCalledTimes(hides ? 1 : 0);
    watch.stop();
  });

  it('does not poll until started and clears its timer when stopped', () => {
    vi.useFakeTimers();
    const onLeave = vi.fn();
    const clock = {
      setInterval: vi.fn((callback: () => void, milliseconds: number) => setInterval(callback, milliseconds)),
      clearInterval: vi.fn((handle: unknown) => clearInterval(handle as ReturnType<typeof setInterval>)),
    };
    const watch = new TabHoverCursorWatch(() => ({ x: 110, y: 60 }), clock, onLeave);

    expect(clock.setInterval).not.toHaveBeenCalled();
    watch.start(rect, () => true);
    expect(clock.setInterval).toHaveBeenCalledOnce();
    watch.stop();
    expect(clock.clearInterval).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
