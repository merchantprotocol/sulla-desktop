// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const TAB_OPEN_TIMING_MARKS = [
  'shellStart',
  'viewCreated',
  'loadURLStart',
  'didFinishLoad',
  'attached',
  'rendererEntryStart',
  'vueMounted',
  'firstContentFrame',
  'firstChatPaint',
] as const;

export type TabOpenTimingMark = typeof TAB_OPEN_TIMING_MARKS[number];

export const TAB_OPEN_RENDERER_MARKS = [
  'rendererEntryStart',
  'vueMounted',
  'firstContentFrame',
  'firstChatPaint',
] as const;

export type TabOpenRendererMark = typeof TAB_OPEN_RENDERER_MARKS[number];
