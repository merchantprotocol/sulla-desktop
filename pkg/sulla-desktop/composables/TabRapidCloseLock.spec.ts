// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TabRapidCloseLock } from './TabRapidCloseLock';

describe('TabRapidCloseLock', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const create = () => {
    const onChange = vi.fn();
    const lock = new TabRapidCloseLock(
      {
        setTimeout:   (callback, delay) => setTimeout(callback, delay),
        clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      },
      onChange,
      250,
    );

    return { lock, onChange };
  };

  it('freezes remaining tab widths across consecutive non-rightmost mouse closes', () => {
    const { lock } = create();
    const widths = new Map([['t1', 140], ['t2', 140], ['t3', 140], ['t4', 140]]);

    lock.onMouseClose('t1', ['t1', 't2', 't3', 't4'], widths);
    expect(lock.isLocked).toBe(true);
    expect(lock.lockedWidths?.get('t2')).toBe(140);
    expect(lock.lockedWidths?.has('t1')).toBe(false);

    // Second consecutive rapid close preserves the frozen widths of survivors.
    lock.onMouseClose('t2', ['t2', 't3', 't4'], new Map([['t2', 200], ['t3', 200], ['t4', 200]]));
    expect(lock.isLocked).toBe(true);
    expect(lock.lockedWidths?.get('t3')).toBe(140);
    expect(lock.lockedWidths?.get('t4')).toBe(140);
  });

  it('unlocks immediately when closing the rightmost tab', () => {
    const { lock } = create();
    const widths = new Map([['t1', 140], ['t2', 140], ['t3', 140]]);

    lock.onMouseClose('t1', ['t1', 't2', 't3'], widths);
    expect(lock.isLocked).toBe(true);

    lock.onMouseClose('t3', ['t2', 't3'], widths);
    expect(lock.isLocked).toBe(false);
    expect(lock.lockedWidths).toBeUndefined();
  });

  it('unlocks 250ms after pointer leaves the strip and cancels unlock if pointer re-enters', () => {
    const { lock } = create();

    lock.onMouseClose('t1', ['t1', 't2', 't3'], new Map([['t1', 120], ['t2', 120], ['t3', 120]]));
    lock.onPointerLeaveStrip();
    vi.advanceTimersByTime(200);
    expect(lock.isLocked).toBe(true);

    // Re-entering cancels the pending unlock.
    lock.onPointerEnterStrip();
    vi.advanceTimersByTime(300);
    expect(lock.isLocked).toBe(true);

    // Leaving again unlocks at 250ms.
    lock.onPointerLeaveStrip();
    vi.advanceTimersByTime(249);
    expect(lock.isLocked).toBe(true);
    vi.advanceTimersByTime(1);
    expect(lock.isLocked).toBe(false);
  });

  it('unlocks immediately on explicit unlock (keyboard, resize, drag, tab add)', () => {
    const { lock, onChange } = create();

    lock.onMouseClose('t1', ['t1', 't2'], new Map([['t1', 130], ['t2', 130]]));
    expect(lock.isLocked).toBe(true);

    lock.unlock();
    expect(lock.isLocked).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('checks rightmost against rendered closeable tabs while preserving widths for all visible tabs', () => {
    const { lock } = create();
    const widths = new Map([['icon-old', 40], ['t1', 140], ['t2', 140]]);

    // Closing non-rightmost closeable tab t1 locks both t2 and the visible icon-old tab.
    lock.onMouseClose('t1', ['t1', 't2'], widths, ['icon-old', 't1', 't2']);
    expect(lock.isLocked).toBe(true);
    expect(lock.lockedWidths?.get('icon-old')).toBe(40);
    expect(lock.lockedWidths?.get('t2')).toBe(140);

    // Closing t2 (the rightmost rendered closeable tab) unlocks immediately even if folded/compact groups follow.
    lock.onMouseClose('t2', ['t2'], widths, ['icon-old', 't2']);
    expect(lock.isLocked).toBe(false);
  });

  it('locks widths when middle-clicking an icon-only tab and unlocks only when middle-clicking the rightmost rendered tab', () => {
    const { lock } = create();
    const widths = new Map([['icon-1', 40], ['icon-2', 40], ['t1', 140], ['t2', 140]]);

    // Middle-clicking a non-rightmost 40px icon tab freezes all visible widths.
    lock.onMouseClose('icon-1', ['t1', 't2'], widths, ['icon-1', 'icon-2', 't1', 't2'], 'middle');
    expect(lock.isLocked).toBe(true);
    expect(lock.lockedWidths?.has('icon-1')).toBe(false);
    expect(lock.lockedWidths?.get('icon-2')).toBe(40);
    expect(lock.lockedWidths?.get('t1')).toBe(140);
    expect(lock.lockedWidths?.get('t2')).toBe(140);

    // Middle-clicking the second icon-only tab preserves frozen widths while t1/t2 remain to its right.
    lock.onMouseClose('icon-2', ['t1', 't2'], widths, ['icon-2', 't1', 't2'], 'middle');
    expect(lock.isLocked).toBe(true);
    expect(lock.lockedWidths?.get('t1')).toBe(140);

    // Middle-clicking the rightmost rendered tab unlocks immediately.
    lock.onMouseClose('t2', ['t1', 't2'], widths, ['t1', 't2'], 'middle');
    expect(lock.isLocked).toBe(false);
  });
});
