// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// syntheticInput.ts — Tells agent-driven input apart from the human's.
//
// webContents 'input-event' fires for synthesized events (sendInputEvent,
// CDP Input.dispatch*) exactly like real ones. Agent input paths stamp the
// target here right before dispatching, so listeners can ignore events that
// arrive inside that window instead of treating the agent as the human.

import type { WebContents } from 'electron';

const SYNTHETIC_WINDOW_MS = 500;
const NATIVE_GESTURE_WINDOW_MS = 1_000;
const inputMarks = new WeakMap<WebContents, { lastSyntheticAt?: number; lastNativeGestureAt?: number }>();

export function markSyntheticInput(wc: WebContents): void {
  const marks = inputMarks.get(wc) ?? {};
  marks.lastSyntheticAt = Date.now();
  inputMarks.set(wc, marks);
}

export function isRecentSyntheticInput(wc: WebContents, now = Date.now()): boolean {
  return now - (inputMarks.get(wc)?.lastSyntheticAt ?? 0) < SYNTHETIC_WINDOW_MS;
}

/** Record one real page input so exactly one immediately requested open may use it. */
export function markNativeUserGesture(wc: WebContents, now = Date.now()): void {
  const marks = inputMarks.get(wc) ?? {};
  marks.lastNativeGestureAt = now;
  inputMarks.set(wc, marks);
}

/** Consume the recent gesture; unrelated or subsequent requests cannot reuse it. */
export function consumeRecentNativeUserGesture(wc: WebContents, now = Date.now()): boolean {
  const marks = inputMarks.get(wc);
  const at = marks?.lastNativeGestureAt;
  if (marks) delete marks.lastNativeGestureAt;
  return at !== undefined && now - at >= 0 && now - at <= NATIVE_GESTURE_WINDOW_MS;
}
