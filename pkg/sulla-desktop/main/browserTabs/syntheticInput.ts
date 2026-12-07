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
const NATIVE_GESTURE_WINDOW_MS = 5_000;
interface InputActivity { syntheticAt?: number; nativeGestureAt?: number }
const inputActivity = new WeakMap<WebContents, InputActivity>();

export function markSyntheticInput(wc: WebContents): void {
  const activity = inputActivity.get(wc) ?? {};
  activity.syntheticAt = Date.now();
  delete activity.nativeGestureAt;
  inputActivity.set(wc, activity);
}

export function isRecentSyntheticInput(wc: WebContents, now = Date.now()): boolean {
  return now - (inputActivity.get(wc)?.syntheticAt ?? 0) < SYNTHETIC_WINDOW_MS;
}

/** Record an input event that did not come from GuestBridge automation. */
export function markNativeUserGesture(wc: WebContents, now = Date.now()): void {
  const activity = inputActivity.get(wc) ?? {};
  activity.nativeGestureAt = now;
  inputActivity.set(wc, activity);
}

/** Popups from agent-owned tabs require a short-lived native gesture. */
export function hasRecentNativeUserGesture(wc: WebContents, now = Date.now()): boolean {
  return now - (inputActivity.get(wc)?.nativeGestureAt ?? 0) < NATIVE_GESTURE_WINDOW_MS;
}

/** Authorize exactly one page-initiated action with the most recent human gesture. */
export function consumeRecentNativeUserGesture(wc: WebContents, now = Date.now()): boolean {
  const activity = inputActivity.get(wc);
  const gestureAt = activity?.nativeGestureAt;
  if (activity) delete activity.nativeGestureAt;
  return gestureAt !== undefined && now >= gestureAt && now - gestureAt < NATIVE_GESTURE_WINDOW_MS;
}
