// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { TabGroupColorToken } from './TabGroupColor';

export const TAB_STRIP_POPUP_PALETTE_TOKENS = [
  'bg-elevated',
  'bg-page',
  'bg-surface-hover',
  'border-default',
  'border-strong',
  'elev-raised',
  'text-primary',
  'text-secondary',
  'text-muted',
  'accent',
  'accent-dim',
  'status-warning',
  'status-error',
] as const;

export type TabStripPopupPaletteToken = typeof TAB_STRIP_POPUP_PALETTE_TOKENS[number];

export type TabStripPopupPalette = Partial<Record<TabStripPopupPaletteToken, string>>;

export interface TabAttentionRow {
  id:        string;
  title:     string;
  reason:    string;
  state:     'you' | 'stalled' | 'working' | 'waiting' | 'monitoring' | 'quiet' | 'idle';
  iconPath?: string;
}

export interface TabAttentionMenu {
  anchor:  { x: number; y: number };
  palette: TabStripPopupPalette;
  title?:  string;
}

export interface TabGroupMenuOption {
  id:         string;
  name:       string;
  colorToken: TabGroupColorToken;
  color:      string;
}

export interface TabStandardContextMenuRequest {
  screenX:    number;
  screenY:    number;
  items:      string[];
  requestId:  string;
  groups?:    TabGroupMenuOption[];
  activeGroupId?: string;
  attention?: never;
  update?:    never;
}

export interface TabAttentionContextMenuRequest {
  items:     TabAttentionRow[];
  requestId: string;
  attention: TabAttentionMenu;
  update:    false;
}

export type TabContextMenuRequest = TabStandardContextMenuRequest | TabAttentionContextMenuRequest;

export interface TabGroupPopoverSwatch {
  token: TabGroupColorToken;
  label: string;
  color: string;
}

export interface TabGroupPopoverChange {
  name?:       string;
  colorToken?: TabGroupColorToken;
}

export interface TabGroupPopoverRequest {
  requestId: string;
  groupId:   string;
  name:      string;
  colorToken: TabGroupColorToken;
  focus:     'name' | 'color';
  anchor:    { x: number; y: number; aboveY: number };
  palette:   TabStripPopupPalette;
  swatches:  TabGroupPopoverSwatch[];
}

export const MAX_TAB_TITLE_GRAPHEMES = 200;

/** Clamp a tab title by grapheme cluster so ZWJ emoji and flags are never split. */
export function clampTabTitle(rawTitle: string, maxGraphemes = MAX_TAB_TITLE_GRAPHEMES): string {
  if (!rawTitle || maxGraphemes <= 0) return '';
  const IntlWithSegmenter = Intl as typeof Intl & {
    Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => {
      segment(input: string): Iterable<{ segment: string }>;
    };
  };

  if (typeof IntlWithSegmenter.Segmenter === 'function') {
    const segmenter = new IntlWithSegmenter.Segmenter(undefined, { granularity: 'grapheme' });
    const out: string[] = [];

    for (const { segment } of segmenter.segment(rawTitle)) {
      if (out.length >= maxGraphemes) break;
      out.push(segment);
    }
    return out.join('');
  }
  const chars = Array.from(rawTitle);

  return chars.length > maxGraphemes ? chars.slice(0, maxGraphemes).join('') : rawTitle;
}

/** Trim and grapheme-clamp an untrusted tab rename title; returns null when empty. */
export function sanitizeTabTitle(rawTitle: unknown, maxGraphemes = MAX_TAB_TITLE_GRAPHEMES): string | null {
  if (typeof rawTitle !== 'string') return null;
  const trimmed = rawTitle.trim();

  if (!trimmed) return null;
  const clamped = clampTabTitle(trimmed, maxGraphemes).trim();

  return clamped.length > 0 ? clamped : null;
}

export interface TabHoverRequest {
  id:          string;
  tabId?:      string;
  anchor:      { x: number; y: number; aboveY: number };
  tabRect:     { x: number; y: number; width: number; height: number };
  palette:     TabStripPopupPalette;
  title:       string;
  status:      string;
  detail:      string;
  working?:    boolean;
  renameable?: boolean;
}
