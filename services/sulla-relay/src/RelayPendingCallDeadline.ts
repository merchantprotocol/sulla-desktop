// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { performance } from 'node:perf_hooks';

import {
  HUMAN_WAIT_IDLE_LIMIT_MS,
  type RequestDeadlineTimers,
} from '../../../packages/runtime-protocol/src/humanWaitHeartbeat.js';

export type RelayPendingCallState = 'running' | 'human_wait' | 'resumed' | 'done';

export type RelayHumanWaitTimeoutReason = 'idle' | 'hard_cap';

export interface RelayPendingCallDeadlineCallbacks {
  onWorkTimeout:      () => void;
  onHumanWaitTimeout: (reason: RelayHumanWaitTimeoutReason) => void;
}

export interface RelayPendingCallDeadlineOptions {
  deadlineMs:            number;
  resultGraceMs:         number;
  humanWaitIdleLimitMs?: number;
  maxHumanWaitMs:        number;
  callbacks:             RelayPendingCallDeadlineCallbacks;
  clock?:                () => number;
  timers?:               RequestDeadlineTimers;
}

const DEFAULT_DEADLINE_TIMERS: RequestDeadlineTimers = {
  set:   (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

const DEFAULT_CLOCK = (): number => performance.now();

/**
 * Server-side deadline state machine (`running -> human_wait -> resumed -> done`)
 * for a pending relay HTTP tool call.
 *
 * Tracks remaining work budget strictly on the relay server so wire messages
 * can never inflate execution budget beyond the initial `deadlineMs`. While
 * waiting on a human decision, pauses the work timer and enforces both a
 * rolling heartbeat idle limit and an absolute hard cap measured from call start.
 */
export class RelayPendingCallDeadline {
  private readonly deadlineMs: number;
  private readonly resultGraceMs: number;
  private readonly humanWaitIdleLimitMs: number;
  private readonly maxHumanWaitMs: number;
  private readonly callbacks: RelayPendingCallDeadlineCallbacks;
  private readonly clock: () => number;
  private readonly timers: RequestDeadlineTimers;

  private readonly callStartedAt: number;
  private currentState: RelayPendingCallState = 'running';
  private remainingWorkMs: number;
  private workSegmentStartedAt: number;
  private workTimer: unknown;
  private idleTimer: unknown;
  private hardCapTimer: unknown;

  constructor(options: RelayPendingCallDeadlineOptions) {
    this.deadlineMs = Math.max(0, options.deadlineMs);
    this.resultGraceMs = Math.max(0, options.resultGraceMs);
    this.humanWaitIdleLimitMs = Math.max(1, options.humanWaitIdleLimitMs ?? HUMAN_WAIT_IDLE_LIMIT_MS);
    this.maxHumanWaitMs = Math.max(0, options.maxHumanWaitMs);
    this.callbacks = options.callbacks;
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.timers = options.timers ?? DEFAULT_DEADLINE_TIMERS;

    this.callStartedAt = this.clock();
    this.workSegmentStartedAt = this.callStartedAt;
    this.remainingWorkMs = this.deadlineMs;
    this.armWorkTimer(this.deadlineMs + this.resultGraceMs);
  }

  get state(): RelayPendingCallState {
    return this.currentState;
  }

  get isWaitingOnHuman(): boolean {
    return this.currentState === 'human_wait';
  }

  get isDone(): boolean {
    return this.currentState === 'done';
  }

  get remainingWorkBudgetMs(): number {
    if (this.currentState === 'running' || this.currentState === 'resumed') {
      const elapsed = Math.max(0, this.clock() - this.workSegmentStartedAt);
      return Math.min(this.deadlineMs, Math.max(0, this.remainingWorkMs - elapsed));
    }
    return this.remainingWorkMs;
  }

  /**
   * Transitions into (or refreshes) `human_wait`: pauses the work timer,
   * subtracts elapsed work once, resets the rolling idle timer, and arms the
   * bounded hard-cap timer once from call start.
   */
  enterHumanWait(): void {
    if (this.currentState === 'done') return;
    const now = this.clock();
    if (this.currentState !== 'human_wait') {
      const elapsedWork = Math.max(0, now - this.workSegmentStartedAt);
      this.remainingWorkMs = Math.min(this.deadlineMs, Math.max(0, this.remainingWorkMs - elapsedWork));
      this.clearWorkTimer();
      this.currentState = 'human_wait';
    }

    const elapsedTotal = Math.max(0, now - this.callStartedAt);
    const remainingHardCap = this.maxHumanWaitMs - elapsedTotal;
    if (remainingHardCap <= 0) {
      this.dispose();
      this.callbacks.onHumanWaitTimeout('hard_cap');
      return;
    }

    this.armIdleTimer();
    if (this.hardCapTimer === undefined) {
      this.hardCapTimer = this.timers.set(() => {
        this.hardCapTimer = undefined;
        if (this.currentState !== 'human_wait') return;
        this.dispose();
        this.callbacks.onHumanWaitTimeout('hard_cap');
      }, remainingHardCap);
    }
  }

  /** Refreshes the rolling idle timer (entering `human_wait` if missed on reconnect). */
  heartbeat(): void {
    this.enterHumanWait();
  }

  /**
   * Exits `human_wait`, clears idle and hard-cap timers, arms the post-resume
   * work timer for `postResumeBudgetMs + resultGraceMs`, and returns the
   * server-computed `postResumeBudgetMs`.
   */
  resumeFromHumanWait(): number {
    if (this.currentState === 'done') return 0;
    if (this.currentState !== 'human_wait') {
      return this.remainingWorkBudgetMs;
    }
    this.clearIdleTimer();
    this.clearHardCapTimer();
    const postResumeBudgetMs = Math.min(Math.max(0, this.remainingWorkMs), this.deadlineMs);
    this.remainingWorkMs = postResumeBudgetMs;
    this.currentState = 'resumed';
    this.workSegmentStartedAt = this.clock();
    this.armWorkTimer(postResumeBudgetMs + this.resultGraceMs);
    return postResumeBudgetMs;
  }

  /** Marks the call completed and clears all timers. */
  complete(): void {
    this.dispose();
  }

  /** Marks the deadline done and clears all timers. */
  dispose(): void {
    this.currentState = 'done';
    this.clearWorkTimer();
    this.clearIdleTimer();
    this.clearHardCapTimer();
  }

  private armWorkTimer(delayMs: number): void {
    this.clearWorkTimer();
    this.workTimer = this.timers.set(() => {
      this.workTimer = undefined;
      if (this.currentState !== 'running' && this.currentState !== 'resumed') return;
      this.dispose();
      this.callbacks.onWorkTimeout();
    }, Math.max(0, delayMs));
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    this.idleTimer = this.timers.set(() => {
      this.idleTimer = undefined;
      if (this.currentState !== 'human_wait') return;
      this.dispose();
      this.callbacks.onHumanWaitTimeout('idle');
    }, this.humanWaitIdleLimitMs);
  }

  private clearWorkTimer(): void {
    if (this.workTimer !== undefined) {
      this.timers.clear(this.workTimer);
      this.workTimer = undefined;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      this.timers.clear(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private clearHardCapTimer(): void {
    if (this.hardCapTimer !== undefined) {
      this.timers.clear(this.hardCapTimer);
      this.hardCapTimer = undefined;
    }
  }
}
