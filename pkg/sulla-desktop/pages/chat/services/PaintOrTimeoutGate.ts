// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Browser frame and timer primitives, injectable so tests can drive them. */
export interface PaintGateScheduler {
  requestFrame(callback: () => void): number;
  cancelFrame(handle: number): void;
  setTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(handle: ReturnType<typeof setTimeout>): void;
}

export class BrowserPaintGateScheduler implements PaintGateScheduler {
  requestFrame(callback: () => void): number { return requestAnimationFrame(() => callback()) }
  cancelFrame(handle: number): void { cancelAnimationFrame(handle) }
  setTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout> { return setTimeout(callback, ms) }
  clearTimer(handle: ReturnType<typeof setTimeout>): void { clearTimeout(handle) }
}

export type PaintGateOutcome = 'painted' | 'timeout';

/**
 * Lets the optimistic user bubble paint before a send continues, without ever
 * making the send depend on paint. A hidden, occluded or starved window may
 * never deliver an animation frame (53 s and 330 s waits were observed on a
 * slower Intel iMac), so the gate resolves on whichever comes first — the
 * next frame or a short timeout — and cancels the other.
 *
 * 150 ms is about nine frames at 60 Hz: a window that is painting delivers a
 * frame well inside it, so the bubble still paints before the IPC work starts,
 * while a window that is not painting adds at most a delay people read as
 * instant and far below the 10 s agent-message delivery budget.
 */
export class PaintOrTimeoutGate {
  static readonly DEFAULT_TIMEOUT_MS = 150;

  constructor(
    private readonly scheduler: PaintGateScheduler = new BrowserPaintGateScheduler(),
    private readonly timeoutMs = PaintOrTimeoutGate.DEFAULT_TIMEOUT_MS,
  ) {}

  wait(): Promise<PaintGateOutcome> {
    return new Promise((resolve) => {
      let settled = false;
      let frame: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (outcome: PaintGateOutcome): void => {
        if (settled) return;
        settled = true;
        if (outcome === 'painted' && timer !== undefined) this.scheduler.clearTimer(timer);
        if (outcome === 'timeout' && frame !== undefined) this.scheduler.cancelFrame(frame);
        resolve(outcome);
      };
      timer = this.scheduler.setTimer(() => settle('timeout'), this.timeoutMs);
      try {
        frame = this.scheduler.requestFrame(() => settle('painted'));
      } catch {
        // No frame source (non-browser context): the timeout still releases the send.
      }
    });
  }
}
