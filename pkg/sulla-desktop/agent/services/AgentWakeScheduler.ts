// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTaskWait, AgentTaskWaitRepository } from '../app/Repositories/AgentTaskWaitRepository';

/**
 * Wake callback result: true (or void) when the wake was delivered or there
 * is nothing left to wake; false when it could not be delivered yet and the
 * claimed wait must be retried rather than dropped.
 */
export type AgentWakeHandler = (wait: AgentTaskWait) => Promise<boolean | void>;

export class AgentWakeScheduler {
  static readonly RETRY_DELAY_MS = 30_000;
  private static readonly MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly leaseTimerOwners = new Map<string, number>();
  private readonly failedAttempts = new Map<string, number>();
  private readonly deliveriesInFlight = new Set<string>();
  private readonly deliveryGenerations = new Map<string, number>();
  private started = false;
  private stopping = new AbortController();
  private starting?: Promise<void>;
  constructor(private readonly waits: AgentTaskWaitRepository, private readonly wake: AgentWakeHandler, private readonly now = () => Date.now(),
    private readonly beforeClaim: (signal: AbortSignal) => Promise<void> = () => Promise.resolve()) {}

  async start(): Promise<void> {
    if (this.started) return;
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    if (this.starting) return this.starting;
    this.starting = (async() => {
      const waits = await this.waits.scheduled();
      if (this.stopping.signal.aborted) return;
      for (const wait of waits) this.schedule(wait);
      this.started = true;
    })().finally(() => { this.starting = undefined });
    return this.starting;
  }

  stop(): void {
    this.stopping.abort();
    this.started = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.leaseTimerOwners.clear();
  }

  schedule(wait: AgentTaskWait): void {
    if (this.stopping.signal.aborted) return;
    const key = `${ wait.jobId }:${ wait.taskIndex }`;
    this.bumpDeliveryGeneration(key);
    this.clearTimer(key);
    this.arm(wait, key, wait.wakeAt.getTime());
  }

  private arm(wait: AgentTaskWait, key: string, wakeAt: number): void {
    const remaining = Math.max(0, wakeAt - this.now());
    const delay = Math.min(remaining, AgentWakeScheduler.MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      if (wakeAt > this.now()) {
        this.arm(wait, key, wakeAt);
        return;
      }
      if (this.leaseTimerOwners.get(key) === wakeAt) this.leaseTimerOwners.delete(key);
      this.fire(wait).catch(err => console.error(`[AgentWakeScheduler] Wake for ${ key } failed:`, err));
    }, delay);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  cancel(jobId: string, taskIndex: number): void {
    const key = `${ jobId }:${ taskIndex }`;
    this.bumpDeliveryGeneration(key);
    this.clearTimer(key);
    this.failedAttempts.delete(key);
  }

  private bumpDeliveryGeneration(key: string): void {
    this.deliveryGenerations.set(key, (this.deliveryGenerations.get(key) ?? 0) + 1);
  }

  private clearTimer(key: string): void {
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
    this.leaseTimerOwners.delete(key);
  }

  private watchClaimLease(wait: AgentTaskWait, key: string, claimedUntil: Date | null | undefined): void {
    if (!claimedUntil || !Number.isFinite(claimedUntil.getTime())) return;
    const expiresAt = claimedUntil.getTime();
    this.leaseTimerOwners.set(key, expiresAt);
    this.arm(wait, key, expiresAt);
  }

  private clearClaimLeaseIfOwned(jobId: string, taskIndex: number, claimedUntil: Date | null | undefined): void {
    if (!claimedUntil) return;
    const key = `${ jobId }:${ taskIndex }`;
    if (this.leaseTimerOwners.get(key) !== claimedUntil.getTime()) return;
    this.clearTimer(key);
  }

  private async fire(wait: AgentTaskWait): Promise<void> {
    const { jobId, taskIndex } = wait;
    const key = `${ jobId }:${ taskIndex }`;
    const generation = this.deliveryGenerations.get(key) ?? 0;
    const deliveryKey = wait.waitId ?? key;
    if (this.deliveriesInFlight.has(deliveryKey)) {
      this.refuseDuplicateWake(jobId, wait.waitId ?? key);
      return;
    }
    this.deliveriesInFlight.add(deliveryKey);
    try {
      await this.deliver(wait, key, generation);
    } finally {
      this.deliveriesInFlight.delete(deliveryKey);
    }
  }

  private async deliver(wait: AgentTaskWait, key: string, generation: number): Promise<void> {
    const { jobId, taskIndex } = wait;
    this.clearTimer(key);
    const signal = this.stopping.signal;
    try { await this.beforeClaim(signal) } catch (error: any) {
      if (error?.name === 'AbortError' || signal.aborted) return;
      // No durable claim or attempt has been spent while infrastructure is unavailable.
      this.schedule({ ...wait, wakeAt: new Date(this.now() + AgentWakeScheduler.RETRY_DELAY_MS), state: 'scheduled' });
      return;
    }
    if (signal.aborted) return;
    const claimed = await this.waits.claim(jobId, taskIndex, wait.waitId);
    if (!claimed) {
      if (wait.waitId && await this.waits.isConsumed?.(wait.waitId)) {
        this.refuseDuplicateWake(jobId, wait.waitId);
      } else if (this.deliveryGenerations.get(key) === generation) {
        // The host timer may fire before PostgreSQL's clock reaches wake_at
        // (notably after sleep). Keep a scheduled row durable and retry later
        // instead of silently dropping it because the host clock passed it.
        await this.rearmScheduledWait(wait, key, generation);
      }
      return;
    }
    if (this.deliveryGenerations.get(key) !== generation) return;
    if (claimed.claimedUntil && await this.waits.ownsClaim?.(jobId, taskIndex, claimed.claimedUntil, claimed.waitId) === false) return;
    if (this.deliveryGenerations.get(key) !== generation) return;
    this.watchClaimLease(claimed, key, claimed.claimedUntil);
    let delivered = false;
    try {
      delivered = (await this.wake(claimed)) !== false;
    } catch (error) {
      console.warn(`[AgentWakeScheduler] Wake for ${ key } threw; releasing it for retry:`, error);
    }
    if (delivered) {
      const completed = claimed.claimedUntil
        ? await this.waits.completeClaim(jobId, taskIndex, claimed.claimedUntil, claimed.waitId)
        : false;
      if (completed) {
        this.clearClaimLeaseIfOwned(jobId, taskIndex, claimed.claimedUntil);
        this.failedAttempts.delete(key);
      }
      return;
    }
    // A claimed wake that was not delivered must go back on the schedule;
    // keeping it claimed strands the parked task with nothing left to wake it.
    const attempts = (this.failedAttempts.get(key) ?? 0) + 1;
    const retryAt = new Date(this.now() + AgentWakeScheduler.RETRY_DELAY_MS * attempts);
    const released = claimed.claimedUntil
      ? await this.waits.release(jobId, taskIndex, retryAt, claimed.claimedUntil, claimed.waitId)
      : null;
    if (released) {
      this.failedAttempts.set(key, attempts);
      this.clearClaimLeaseIfOwned(jobId, taskIndex, claimed.claimedUntil);
      this.schedule(released);
    }
  }

  private refuseDuplicateWake(jobId: string, waitId: string): void {
    console.warn(`[AgentWait] duplicate wake refused job=${ jobId } wait=${ waitId }`);
  }

  private async rearmScheduledWait(wait: AgentTaskWait, key: string, generation: number): Promise<void> {
    const { jobId, taskIndex } = wait;
    if (this.deliveryGenerations.get(key) !== generation) return;
    const retryAtFor = (current: AgentTaskWait) => new Date(Math.max(
      current.wakeAt.getTime(),
      this.now() + AgentWakeScheduler.RETRY_DELAY_MS,
    ));
    let scheduled = await this.waits.deferScheduled(jobId, taskIndex, retryAtFor(wait), wait.waitId);
    if (!scheduled) {
      const current = await this.waits.pending(jobId, taskIndex);
      if (!current || this.deliveryGenerations.get(key) !== generation) return;
      scheduled = await this.waits.deferScheduled(jobId, taskIndex, retryAtFor(current), current.waitId);
    }
    if (scheduled && this.deliveryGenerations.get(key) === generation) this.schedule(scheduled);
  }
}
