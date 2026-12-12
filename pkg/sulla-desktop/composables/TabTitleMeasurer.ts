// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface TabTitleFontStyle {
  fontWeight:     500 | 600;
  fontSizePx:     number;
  fontFamily:     string;
  letterSpacing?: string;
}

export interface CanvasMeasureContext {
  font:           string;
  letterSpacing?: string;
  measureText(text: string): { width: number };
}

export type CanvasContextFactory = () => CanvasMeasureContext | null;

const DEFAULT_FONT_FAMILY = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';
const DEFAULT_FONT_SIZE_PX = 13;
const DEFAULT_LETTER_SPACING = '0.01em';
const MAX_CACHE_ENTRIES = 2048;

function createDefaultCanvasContext(): CanvasMeasureContext | null {
  if (typeof document === 'undefined') return null;
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) return null;
  try {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');

    return context ? (context as unknown as CanvasMeasureContext) : null;
  } catch {
    return null;
  }
}

function parseLetterSpacingPx(letterSpacing: string | undefined, fontSizePx: number): number {
  if (!letterSpacing || letterSpacing === 'normal') return 0;
  const trimmed = letterSpacing.trim().toLowerCase();

  if (trimmed.endsWith('em')) {
    const value = Number.parseFloat(trimmed.slice(0, -2));

    return Number.isFinite(value) ? value * fontSizePx : 0;
  }
  if (trimmed.endsWith('px')) {
    const value = Number.parseFloat(trimmed.slice(0, -2));

    return Number.isFinite(value) ? value : 0;
  }
  return 0;
}

function segmentGraphemes(text: string): string[] {
  if (!text) return [];
  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => {
      segment(input: string): Iterable<{ segment: string }>;
    };
  };

  if (typeof IntlWithSegmenter.Segmenter === 'function') {
    const segmenter = new IntlWithSegmenter.Segmenter(undefined, { granularity: 'grapheme' });

    return Array.from(segmenter.segment(text), item => item.segment);
  }
  return Array.from(text);
}

/** Deterministic fallback estimator when 2D canvas is unavailable (e.g. jsdom/headless unit tests). */
function estimateTextWidth(text: string, style: TabTitleFontStyle): number {
  if (!text) return 0;
  const graphemes = segmentGraphemes(text);
  const weightScale = style.fontWeight >= 600 ? 1.05 : 1;
  const spacingPx = parseLetterSpacingPx(style.letterSpacing ?? DEFAULT_LETTER_SPACING, style.fontSizePx);
  let width = 0;

  for (const grapheme of graphemes) {
    const code = grapheme.codePointAt(0) ?? 0;

    if (grapheme === ' ') {
      width += style.fontSizePx * 0.32;
    } else if (/^[\u0021\u0027\u002c\u002e\u003a\u003b\u0049\u0069\u006c\u007c1]$/.test(grapheme)) {
      width += style.fontSizePx * 0.36 * weightScale;
    } else if (/^[MWmw@%]$/.test(grapheme)) {
      width += style.fontSizePx * 0.82 * weightScale;
    } else if (grapheme.length > 1 || code >= 0x1F000 || /\p{Extended_Pictographic}/u.test(grapheme)) {
      // Emoji / ZWJ sequences / flags occupy roughly one square em+ padding.
      width += style.fontSizePx * 1.15;
    } else if (
      (code >= 0x1100 && code <= 0x11FF) ||
      (code >= 0x2E80 && code <= 0x9FFF) ||
      (code >= 0xAC00 && code <= 0xD7AF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0xFF01 && code <= 0xFF60)
    ) {
      // Fullwidth / CJK glyphs.
      width += style.fontSizePx * 1.0 * weightScale;
    } else if (code >= 0x0590 && code <= 0x08FF) {
      // Hebrew / Arabic / RTL scripts.
      width += style.fontSizePx * 0.56 * weightScale;
    } else if (/^[A-Z]$/.test(grapheme)) {
      width += style.fontSizePx * 0.68 * weightScale;
    } else {
      width += style.fontSizePx * 0.57 * weightScale;
    }
  }

  if (graphemes.length > 1 && spacingPx !== 0) {
    width += (graphemes.length - 1) * spacingPx;
  }

  return Math.ceil(width);
}

/** Off-DOM cached title width measurer shared by the tab strip layout allocator. */
export class TabTitleMeasurer {
  private readonly cache = new Map<string, number>();
  private context: CanvasMeasureContext | null | undefined;

  constructor(private readonly createContext: CanvasContextFactory = createDefaultCanvasContext) {}

  measure(label: string, style: Partial<TabTitleFontStyle> = {}): number {
    if (!label) return 0;
    const normalized: TabTitleFontStyle = {
      fontWeight:    style.fontWeight === 600 ? 600 : 500,
      fontSizePx:    Number.isFinite(style.fontSizePx) && (style.fontSizePx ?? 0) > 0 ? style.fontSizePx! : DEFAULT_FONT_SIZE_PX,
      fontFamily:    style.fontFamily?.trim() || DEFAULT_FONT_FAMILY,
      letterSpacing: style.letterSpacing ?? DEFAULT_LETTER_SPACING,
    };
    const key = `${ normalized.fontWeight }\0${ normalized.fontSizePx }\0${ normalized.fontFamily }\0${ normalized.letterSpacing }\0${ label }`;
    const cached = this.cache.get(key);

    if (cached !== undefined) return cached;

    const width = this.measureUncached(label, normalized);

    if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
    this.cache.set(key, width);
    return width;
  }

  readFontStyle(element: HTMLElement | null, fontWeight: 500 | 600): TabTitleFontStyle {
    if (!element || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
      return {
        fontWeight,
        fontSizePx:    DEFAULT_FONT_SIZE_PX,
        fontFamily:    DEFAULT_FONT_FAMILY,
        letterSpacing: DEFAULT_LETTER_SPACING,
      };
    }

    const computed = window.getComputedStyle(element);
    const parsedSize = Number.parseFloat(computed.fontSize);
    const fontSizePx = Number.isFinite(parsedSize) && parsedSize > 0 ? parsedSize : DEFAULT_FONT_SIZE_PX;
    const fontFamily = computed.fontFamily?.trim() || DEFAULT_FONT_FAMILY;
    const rawSpacing = computed.letterSpacing?.trim();
    const letterSpacing = rawSpacing && rawSpacing !== 'normal' ? rawSpacing : DEFAULT_LETTER_SPACING;

    return { fontWeight, fontSizePx, fontFamily, letterSpacing };
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }

  private resolveContext(): CanvasMeasureContext | null {
    if (this.context === undefined) this.context = this.createContext();
    return this.context;
  }

  private measureUncached(label: string, style: TabTitleFontStyle): number {
    const context = this.resolveContext();

    if (context && typeof context.measureText === 'function') {
      context.font = `${ style.fontWeight } ${ style.fontSizePx }px ${ style.fontFamily }`;
      const letterSpacing = style.letterSpacing ?? DEFAULT_LETTER_SPACING;
      let appliedLetterSpacing = false;

      if ('letterSpacing' in context) {
        try {
          context.letterSpacing = letterSpacing;
          appliedLetterSpacing = true;
        } catch {
          appliedLetterSpacing = false;
        }
      }

      const measured = context.measureText(label)?.width;

      if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
        const extraSpacing = appliedLetterSpacing
          ? 0
          : Math.max(0, segmentGraphemes(label).length - 1) * parseLetterSpacingPx(letterSpacing, style.fontSizePx);

        return Math.ceil(measured + extraSpacing);
      }
    }

    return estimateTextWidth(label, style);
  }
}
