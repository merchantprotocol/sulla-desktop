// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Lets a tool mark the part of its call that waits on a human decision. */
export interface HumanWaitScope {
  whileWaitingOnHuman<T>(work: Promise<T>): Promise<T>;
}

/** Told when a call starts waiting on a human, so the transport can tell its caller. */
export interface HumanWaitListener {
  humanWaitStarted(): void;
}

export interface DeadlineTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const SYSTEM_TIMERS: DeadlineTimers = {
  set:   (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * A tool-call deadline that only counts the tool's own work. Time spent waiting
 * on a human approval or decision is not charged against the budget (Jonathon:
 * waiting on the human never gets a worker killed). The wait itself still ends
 * on the decision, the caller's own stop/abort, or the decision's expiry.
 */
export class HumanWaitAwareDeadline implements HumanWaitScope {
  private readonly controller = new AbortController();
  private remainingMs: number;
  private armedAt = 0;
  private timer: unknown;
  private humanWaits = 0;

  constructor(
    budgetMs: number,
    private readonly clock: () => number = Date.now,
    private readonly timers: DeadlineTimers = SYSTEM_TIMERS,
    private readonly listener?: HumanWaitListener,
  ) {
    this.remainingMs = Math.max(0, budgetMs);
    this.arm();
  }

  /** Aborts once the tool's own work has used the whole budget. */
  get signal(): AbortSignal { return this.controller.signal }

  async whileWaitingOnHuman<T>(work: Promise<T>): Promise<T> {
    this.pause();
    try {
      return await work;
    } finally {
      this.resume();
    }
  }

  dispose(): void {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (this.controller.signal.aborted) return;
    this.armedAt = this.clock();
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      this.controller.abort(new Error('Tool deadline exceeded'));
    }, this.remainingMs);
  }

  private pause(): void {
    if (this.humanWaits++ > 0 || this.controller.signal.aborted) return;
    this.dispose();
    this.remainingMs = Math.max(0, this.remainingMs - (this.clock() - this.armedAt));
    this.listener?.humanWaitStarted();
  }

  private resume(): void {
    if (--this.humanWaits > 0) return;
    this.arm();
  }
}
