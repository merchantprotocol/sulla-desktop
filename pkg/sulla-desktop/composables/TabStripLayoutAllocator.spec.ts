// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  calculateTabStripLayout,
  TabStripLayoutAllocator,
  type TabStripLayoutGroup,
  type TabStripLayoutTab,
} from './TabStripLayoutAllocator';

function tab(id: string, titleWidth: number, overrides: Partial<TabStripLayoutTab> = {}): TabStripLayoutTab {
  return {
    id,
    titleWidth,
    isActive:  false,
    pinned:    false,
    closeable: true,
    busy:      false,
    ...overrides,
  };
}

describe('TabStripLayoutAllocator (Option B)', () => {
  it('sizes content-hugging tabs within [72, 260] inactive and up to 420 active, with 40px pinned tabs', () => {
    const result = calculateTabStripLayout({
      availableWidth: 1440,
      groups:         [],
      tabs:           [
        tab('pin', 120, { pinned: true, closeable: false }),
        tab('tiny', 8), // 8 + 48 = 56 -> clamped up to 72
        tab('betapp', 45), // 45 + 48 = 93
        tab('qa', 66), // 66 + 48 = 114
        tab('long-inactive', 400), // 400 + 48 = 448 -> clamped to 260 (overflowing)
        tab('active-long', 320, { isActive: true }), // 320 + 74 = 394 <= 420 (fits completely!)
      ],
    });

    expect(result.tabs.get('pin')).toMatchObject({ width: 40, mode: 'pinned', isOverflowing: false });
    expect(result.tabs.get('tiny')).toMatchObject({ width: 72, mode: 'full', isOverflowing: false });
    expect(result.tabs.get('betapp')).toMatchObject({ width: 93, mode: 'full', isOverflowing: false });
    expect(result.tabs.get('qa')).toMatchObject({ width: 114, mode: 'full', isOverflowing: false });
    expect(result.tabs.get('long-inactive')).toMatchObject({ width: 260, mode: 'full', isOverflowing: true });
    expect(result.tabs.get('active-long')).toMatchObject({ width: 394, mode: 'full', isOverflowing: false });
    expect(result.overflowTabIds).toEqual([]);
  });

  it('water-levels widest inactive titles first so short titles stay full width and never truncate while a longer inactive title stays wider', () => {
    const result = calculateTabStripLayout({
      availableWidth: 760,
      groups:         [],
      tabs:           [
        tab('short-a', 45), // desired 93
        tab('short-b', 66), // desired 114
        tab('long-a', 190), // desired 238
        tab('long-b', 210), // desired 258
        tab('active', 180, { isActive: true }), // desired 254
      ],
    });

    const shortA = result.tabs.get('short-a')!;
    const shortB = result.tabs.get('short-b')!;
    const longA = result.tabs.get('long-a')!;
    const longB = result.tabs.get('long-b')!;
    const active = result.tabs.get('active')!;

    expect(shortA).toMatchObject({ width: 93, mode: 'full', isOverflowing: false });
    expect(shortB).toMatchObject({ width: 114, mode: 'full', isOverflowing: false });
    expect(longA.mode).toBe('capped');
    expect(longB.mode).toBe('capped');
    expect(longA.isOverflowing).toBe(true);
    expect(longB.isOverflowing).toBe(true);
    expect(Math.abs(longA.width - longB.width)).toBeLessThanOrEqual(1);
    expect(longA.width).toBeGreaterThanOrEqual(112);
    expect(active.width).toBeGreaterThanOrEqual(200);
  });

  it('compacts non-active user groups first and NEVER compacts the group containing the active tab', () => {
    const tabs: TabStripLayoutTab[] = [
      tab('u1', 150),
      tab('g1-a', 150, { groupId: 'g-active', isActive: true }),
      tab('g1-b', 150, { groupId: 'g-active' }),
      tab('g2-a', 150, { groupId: 'g-idle' }),
      tab('g2-b', 150, { groupId: 'g-idle' }),
      tab('g2-c', 150, { groupId: 'g-idle' }),
      tab('g2-d', 150, { groupId: 'g-idle' }),
    ];
    const groups: TabStripLayoutGroup[] = [
      { id: 'g-active', tabs: [{ id: 'g1-a' }, { id: 'g1-b' }], baseWidth: 96, foldedWidth: 86 },
      { id: 'g-idle', tabs: [{ id: 'g2-a' }, { id: 'g2-b' }, { id: 'g2-c' }, { id: 'g2-d' }], baseWidth: 96, foldedWidth: 86 },
    ];

    const result = calculateTabStripLayout({ availableWidth: 720, tabs, groups });
    const activeGroup = result.groups.find(g => g.id === 'g-active')!;
    const idleGroup = result.groups.find(g => g.id === 'g-idle')!;

    expect(activeGroup.presentation).toBe('expanded');
    expect(idleGroup.presentation).toBe('compact');
    expect(result.tabs.get('g1-a')!.width).toBeGreaterThanOrEqual(120);
  });

  it('collapses oldest idle ungrouped tabs one-by-one to 40px icons while keeping active and busy tabs readable', () => {
    const tabs: TabStripLayoutTab[] = [
      tab('idle-old', 160, { lastActiveAt: 100 }),
      tab('idle-mid', 160, { lastActiveAt: 200 }),
      tab('busy-work', 160, { busy: true, lastActiveAt: 50 }),
      tab('active', 240, { isActive: true, lastActiveAt: 500 }),
      tab('busy-you', 160, { busy: true, lastActiveAt: 80 }),
      tab('idle-new', 160, { lastActiveAt: 400 }),
    ];

    // Budget fits active (~200) + 2 busy (~112 each) + idle-new (112) + 2 collapsed 40px icons (~616 + gaps)
    const result = calculateTabStripLayout({ availableWidth: 660, tabs, groups: [] });

    expect(result.tabs.get('idle-old')).toMatchObject({ width: 40, mode: 'icon', isOverflowing: false });
    expect(result.tabs.get('idle-mid')).toMatchObject({ width: 40, mode: 'icon', isOverflowing: false });
    expect(result.tabs.get('idle-new')!.mode).not.toBe('icon');
    expect(result.tabs.get('busy-work')!.mode).not.toBe('icon');
    expect(result.tabs.get('busy-you')!.mode).not.toBe('icon');
    expect(result.tabs.get('active')!.width).toBeGreaterThanOrEqual(200);
  });

  it('moves extreme excess tabs into strip overflow (+N) on narrow/30+ tab strips without ever overflowing the active tab', () => {
    const tabs: TabStripLayoutTab[] = Array.from({ length: 32 }, (_, idx) =>
      tab(`t-${ idx }`, 140, { isActive: idx === 15, lastActiveAt: idx * 10 }),
    );

    const result = calculateTabStripLayout({ availableWidth: 900, tabs, groups: [] });

    expect(result.overflowTabIds.length).toBeGreaterThan(0);
    expect(result.overflowTabIds).not.toContain('t-15');
    expect(result.tabs.get('t-15')!.mode).not.toBe('overflow');
    expect(result.tabs.get('t-15')!.width).toBeGreaterThanOrEqual(120);

    // Every visible tab + overflow button must fit within availableWidth.
    const visibleTabs = tabs.filter(t => !result.overflowTabIds.includes(t.id));
    const visibleWidthSum = visibleTabs.reduce((sum, t) => sum + (result.tabs.get(t.id)?.width ?? 0), 0);
    const totalWithGapsAndOverflow = visibleWidthSum + Math.max(0, visibleTabs.length - 1) * 2 + 38 + 8;

    expect(totalWithGapsAndOverflow).toBeLessThanOrEqual(900);
  });

  it('holds a ~24px hysteresis dead band on idle->icon and group compacting transitions to prevent resize flicker', () => {
    const tabs: TabStripLayoutTab[] = [
      tab('idle-1', 160, { lastActiveAt: 10 }),
      tab('idle-2', 160, { lastActiveAt: 20 }),
      tab('idle-3', 160, { lastActiveAt: 30 }),
      tab('active', 220, { isActive: true, lastActiveAt: 100 }),
    ];

    // Exact readable floor needed: 3 * 112 + 200 + 3*2 (gaps) + 8 (right pad) = 550px.
    const passTight = new TabStripLayoutAllocator({ availableWidth: 546, tabs, groups: [] }).allocate();

    expect(passTight.tabs.get('idle-1')!.mode).toBe('icon');
    expect(passTight.hysteresis.iconTabIds).toContain('idle-1');

    // Expanding by only 14px (546 -> 560, inside the 24px dead band above 550) must NOT flicker idle-1 back to readable.
    const passDeadBand = new TabStripLayoutAllocator({
      availableWidth: 560,
      tabs,
      groups:         [],
      hysteresis:     passTight.hysteresis,
    }).allocate();

    expect(passDeadBand.tabs.get('idle-1')!.mode).toBe('icon');

    // Expanding past 550 + 24 = 574 releases hysteresis cleanly.
    const passExpanded = new TabStripLayoutAllocator({
      availableWidth: 580,
      tabs,
      groups:         [],
      hysteresis:     passDeadBand.hysteresis,
    }).allocate();

    expect(passExpanded.tabs.get('idle-1')!.mode).not.toBe('icon');
  });

  it('preserves frozen lockedWidths during rapid-close/drag while they fit in the strip', () => {
    const tabs: TabStripLayoutTab[] = [
      tab('a', 180),
      tab('b', 180, { isActive: true }),
    ];
    const locked = new Map<string, number>([
      ['a', 130],
      ['b', 130],
    ]);

    const result = calculateTabStripLayout({ availableWidth: 1000, tabs, groups: [], lockedWidths: locked });

    expect(result.tabs.get('a')!.width).toBe(130);
    expect(result.tabs.get('b')!.width).toBe(130);
  });
});
