// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { TabDragGeometry } from './TabDragGeometry';

describe('TabDragGeometry', () => {
  it('dragging a 90px short tab across a 360px active tab uses dragged-centre vs neighbour-midpoint with zero flip-flop', () => {
    const geometry = new TabDragGeometry();

    // Initial layout: [short: 0..90 (index 0)] [active: 92..452 (index 1, midpoint 272)]
    geometry.start(
      'short',
      90,
      [{ tabId: 'active', index: 1, left: 92, width: 360 }],
      new Map([['short', 90], ['active', 360]]),
    );

    // Visual left 226 -> draggedCenterX = 271 <= 272 -> no swap yet.
    expect(geometry.resolveSwap(226, 0)).toBeNull();

    // Visual left 228 -> draggedCenterX = 273 > 272 -> swaps past active!
    const swapRight = geometry.resolveSwap(228, 0);

    expect(swapRight).toEqual({ targetTabId: 'active', beforeTarget: false, targetIndex: 1 });

    // After reorder: [active: 0..360 (index 0, midpoint 180)] [short: 362..452 (index 1)]
    geometry.refreshNeighbours([{ tabId: 'active', index: 0, left: 0, width: 360 }]);

    // Holding the exact same visualLeft (228) MUST NOT flip-flop back! (draggedCenterX = 273 > 180)
    expect(geometry.resolveSwap(228, 1)).toBeNull();
    // Moving back within the >= 20px dead band (180 - 24 = 156 -> visualLeft 111..228) stays stable.
    expect(geometry.resolveSwap(140, 1)).toBeNull();
    expect(geometry.resolveSwap(111, 1)).toBeNull();

    // Dragging cleanly past active's midpoint minus 24px hysteresis (156): visualLeft 110 -> draggedCenterX = 155 < 156 -> swaps back left!
    const swapLeft = geometry.resolveSwap(110, 1);

    expect(swapLeft).toEqual({ targetTabId: 'active', beforeTarget: true, targetIndex: 0 });
  });

  it('dragging a 360px active tab across a 90px short tab enforces a >= 20px hysteresis dead band in both directions', () => {
    const geometry = new TabDragGeometry();

    // Initial layout: [short: 0..90 (index 0, midpoint 45)] [active: 92..452 (index 1)]
    geometry.start(
      'active',
      360,
      [{ tabId: 'short', index: 0, left: 0, width: 90 }],
      new Map([['short', 90], ['active', 360]]),
    );

    expect(geometry.resolveSwap(46, 1)).toBeNull();
    // Moving left past short's midpoint (45): visualLeft = 44 -> swaps left!
    expect(geometry.resolveSwap(44, 1)).toEqual({ targetTabId: 'short', beforeTarget: true, targetIndex: 0 });

    // After reorder: [active: 0..360 (index 0)] [short: 362..452 (index 1, midpoint 407)]
    geometry.refreshNeighbours([{ tabId: 'short', index: 1, left: 362, width: 90 }]);

    // At the exact same visualLeft (44) and across >= 20px of pointer jitter (44..71 -> 27px dead band), zero flip-flop!
    expect(geometry.resolveSwap(44, 0)).toBeNull();
    expect(geometry.resolveSwap(48, 0)).toBeNull();
    expect(geometry.resolveSwap(64, 0)).toBeNull();
    expect(geometry.resolveSwap(71, 0)).toBeNull();

    // Moving right past midpoint (407) + 24px hysteresis (431): visualLeft = 72 -> draggedRight = 432 > 431 -> swaps right!
    expect(geometry.resolveSwap(72, 0)).toEqual({ targetTabId: 'short', beforeTarget: false, targetIndex: 1 });

    // Reversing left immediately after swapping right also enforces the 24px dead band (45 - 24 = 21).
    geometry.refreshNeighbours([{ tabId: 'short', index: 0, left: 0, width: 90 }]);
    expect(geometry.resolveSwap(44, 1)).toBeNull();
    expect(geometry.resolveSwap(22, 1)).toBeNull();
    expect(geometry.resolveSwap(20, 1)).toEqual({ targetTabId: 'short', beforeTarget: true, targetIndex: 0 });
  });

  it('freezes widths at drag start and clears state on reset()', () => {
    const geometry = new TabDragGeometry();

    geometry.start('a', 150, [{ tabId: 'b', index: 1, left: 152, width: 150 }], new Map([['a', 150], ['b', 150]]));
    expect(geometry.active).toBe(true);
    expect(geometry.lockedWidths?.get('a')).toBe(150);

    geometry.reset();
    expect(geometry.active).toBe(false);
    expect(geometry.lockedWidths).toBeUndefined();
    expect(geometry.resolveSwap(200, 0)).toBeNull();
  });
});
