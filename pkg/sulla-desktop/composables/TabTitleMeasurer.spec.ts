// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { TabTitleMeasurer, type CanvasMeasureContext } from './TabTitleMeasurer';

describe('TabTitleMeasurer', () => {
  it('caches measured widths by label, fontWeight, fontSize, fontFamily, and letterSpacing and clears on clear()', () => {
    const measureText = vi.fn((text: string) => ({
      width: text.length * (context.font.startsWith('600 ') ? 8.5 : 7.5),
    }));
    const context: CanvasMeasureContext = {
      font:          '',
      letterSpacing: '0px',
      measureText,
    };
    const measurer = new TabTitleMeasurer(() => context);

    const w1 = measurer.measure('BetApp', { fontWeight: 500, fontSizePx: 13, fontFamily: 'Inter', letterSpacing: '0.01em' });
    const w2 = measurer.measure('BetApp', { fontWeight: 500, fontSizePx: 13, fontFamily: 'Inter', letterSpacing: '0.01em' });

    expect(w1).toBe(w2);
    expect(measureText).toHaveBeenCalledTimes(1);
    expect(context.letterSpacing).toBe('0.01em');

    // Weight 600 misses the 500 cache entry and measures wider.
    const wBold = measurer.measure('BetApp', { fontWeight: 600, fontSizePx: 13, fontFamily: 'Inter', letterSpacing: '0.01em' });

    expect(wBold).toBeGreaterThan(w1);
    expect(measureText).toHaveBeenCalledTimes(2);

    // Different font family misses the cache.
    measurer.measure('BetApp', { fontWeight: 500, fontSizePx: 13, fontFamily: 'Roboto', letterSpacing: '0.01em' });
    expect(measureText).toHaveBeenCalledTimes(3);

    // clear() invalidates all entries.
    measurer.clear();
    expect(measurer.size).toBe(0);
    measurer.measure('BetApp', { fontWeight: 500, fontSizePx: 13, fontFamily: 'Inter', letterSpacing: '0.01em' });
    expect(measureText).toHaveBeenCalledTimes(4);
  });

  it('deterministically estimates 1-char, 200-char, emoji, and RTL text when canvas is unavailable', () => {
    const measurer = new TabTitleMeasurer(() => null);

    expect(measurer.measure('')).toBe(0);

    const single = measurer.measure('A', { fontWeight: 500 });
    const short = measurer.measure('BetApp', { fontWeight: 500 });
    const long200 = measurer.measure('x'.repeat(200), { fontWeight: 500 });
    const boldShort = measurer.measure('BetApp', { fontWeight: 600 });
    const emoji = measurer.measure('🚀👨‍👩‍👧‍👦', { fontWeight: 500 });
    const rtl = measurer.measure('مرحبا بالعالم', { fontWeight: 500 });

    expect(single).toBeGreaterThan(0);
    expect(short).toBeGreaterThan(single);
    expect(boldShort).toBeGreaterThanOrEqual(short);
    expect(long200).toBeGreaterThan(short * 10);
    expect(emoji).toBeGreaterThan(single * 2);
    expect(rtl).toBeGreaterThan(single * 5);
  });

  it('reads computed font size, family, and letter-spacing from the actual tab label element', () => {
    const measurer = new TabTitleMeasurer(() => null);
    const fakeContainer = { tagName: 'DIV' } as unknown as HTMLElement;
    const fakeLabel = { tagName: 'SPAN' } as unknown as HTMLElement;
    const getComputedStyle = vi.fn((element: HTMLElement) => (
      element === fakeLabel
        ? { fontSize: '13px', fontFamily: '"JetBrains Mono", sans-serif', letterSpacing: '0.02em' }
        : { fontSize: '14px', fontFamily: 'system-ui', letterSpacing: 'normal' }
    ));

    vi.stubGlobal('window', { getComputedStyle });
    try {
      const labelStyle = measurer.readFontStyle(fakeLabel, 500);
      const containerStyle = measurer.readFontStyle(fakeContainer, 500);

      expect(labelStyle).toEqual({
        fontWeight:    500,
        fontSizePx:    13,
        fontFamily:    '"JetBrains Mono", sans-serif',
        letterSpacing: '0.02em',
      });
      expect(containerStyle.fontSizePx).toBe(14);
      expect(labelStyle.fontSizePx).not.toBe(containerStyle.fontSizePx);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
