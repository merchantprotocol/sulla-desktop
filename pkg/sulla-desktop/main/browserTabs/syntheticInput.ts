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
const inputMarks = new WeakMap<WebContents, { lastSyntheticAt?: number }>();

export function markSyntheticInput(wc: WebContents): void {
  const marks = inputMarks.get(wc) ?? {};
  marks.lastSyntheticAt = Date.now();
  inputMarks.set(wc, marks);
}

export function isRecentSyntheticInput(wc: WebContents, now = Date.now()): boolean {
  return now - (inputMarks.get(wc)?.lastSyntheticAt ?? 0) < SYNTHETIC_WINDOW_MS;
}
