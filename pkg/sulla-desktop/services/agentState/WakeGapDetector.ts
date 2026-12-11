// SPDX-License-Identifier: GPL-2.0-or-later

export interface WakeClock { now(): number }

/**
 * Detects a machine wake from inside a renderer. The renderer's own periodic
 * timer stops while the machine sleeps, so a wall-clock gap between two
 * heartbeats that is longer than the timer period plus slack means the machine
 * slept in between. This does not depend on the main process's resume IPC
 * arriving first.
 */
export class WakeGapDetector {
  private lastSeenAt: number;

  constructor(private readonly clock: WakeClock, private readonly thresholdMs: number) {
    this.lastSeenAt = clock.now();
  }

  /** Records a heartbeat. True when the gap since the previous one means the machine slept. */
  observe(): boolean {
    const at = this.clock.now();
    const gap = at - this.lastSeenAt;
    this.lastSeenAt = at;

    return gap > this.thresholdMs;
  }

  /** A wake already handled elsewhere: start counting from now. */
  reset(): void {
    this.lastSeenAt = this.clock.now();
  }
}
