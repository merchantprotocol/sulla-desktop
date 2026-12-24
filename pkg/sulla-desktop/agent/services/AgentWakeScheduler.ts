// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WakeClockSkewPolicy } from './WakeClockSkewPolicy';

import type { AgentTaskWait, AgentTaskWaitRepository } from '../app/Repositories/AgentTaskWaitRepository';

/**
 * Wake callback result: true (or void) when the wake was delivered or there
 * is nothing left to wake; false when it could not be delivered yet and the
 * claimed wait must be retried rather than dropped.
 */
export type AgentWakeHandler = (wait: AgentTaskWait) => Promise<boolean | void>;

interface InFlightDelivery {
  token: symbol;
  leaseExpiresAtMs: number | null;
  active: boolean;
  tookOwnership: boolean;
}

/**
 * Schedules and delivers durable delegated-task waits.
 *
 * When rows carry DB clock metadata (`dbNow`/`remainingMs`/`claimedRemainingMs`)
 * captured in the same SQL statement as `wakeAt`/`claimedUntil`, all timer and
 * lease delays are computed in the database clock frame via `WakeClockSkewPolicy`.
 * Local retry copies strip DB clock metadata so stale values are never paired
 * with host-computed timestamps.
 */
export class AgentWakeScheduler {
  static readonly RETRY_DELAY_MS = 30_000;
  /**
   * Upper bound on the backoff between deferred deliveries (the thread was
   * busy). The delay grows linearly (30s, 60s, ...) and then holds at this cap,
   * so a due wait always has a timer re-armed and is retried at least every
   * five minutes until it is delivered or cancelled. There is no attempt cap:
   * a wait that stops being retried strands its parked task until restart.
   */
  static readonly MAX_RETRY_DELAY_MS = 5 * 60_000;
  static readonly SKEW_CUSHION_MS = WakeClockSkewPolicy.DEFAULT_SKEW_CUSHION_MS;
  private static readonly MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly leaseTimerOwners = new Map<string, number>();
  private readonly failedAttempts = new Map<string, number>();
  private readonly earlyClaimAttempts = new Map<string, number>();
  private readonly deliveriesInFlight = new Map<string, InFlightDelivery>();
  private readonly deliveryGenerations = new Map<string, number>();
  private started = false;
  private stopping = new AbortController();
  private starting?: Promise<void>;

  constructor(
    private readonly waits: AgentTaskWaitRepository,
    private readonly wake: AgentWakeHandler,
    private readonly now = () => Date.now(),
    private readonly beforeClaim: (signal: AbortSignal) => Promise<void> = () => Promise.resolve(),
    private readonly clockSkewPolicy = new WakeClockSkewPolicy(
      AgentWakeScheduler.SKEW_CUSHION_MS,
      WakeClockSkewPolicy.DEFAULT_EARLY_BACKOFF_BASE_MS,
      AgentWakeScheduler.RETRY_DELAY_MS,
    ),
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    if (this.starting) return this.starting;
    this.starting = (async() => {
      const [waits, leasedClaims] = await Promise.all([
        this.waits.scheduled(),
        this.waits.leasedClaims?.() ?? Promise.resolve([] as AgentTaskWait[]),
      ]);
      if (this.stopping.signal.aborted) return;
      for (const wait of waits) this.schedule(wait);
      // Restart-only recovery: a claim left by the previous process still has a future
      // lease, so scheduled() skips it. Arm one one-shot timer per wait at its lease
      // expiry (plus skew cushion); no periodic sweep is needed.
      for (const claimed of leasedClaims) this.watchInheritedClaim(claimed);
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
    this.earlyClaimAttempts.clear();
  }

  schedule(wait: AgentTaskWait): void {
    if (this.stopping.signal.aborted) return;
    const key = this.taskKey(wait.jobId, wait.taskIndex);
    this.bumpDeliveryGeneration(key);
    this.earlyClaimAttempts.delete(key);
    this.clearTimer(key);
    const nowMs = this.now();
    const delay = this.clockSkewPolicy.wakeDelayMs(wait, nowMs);
    this.arm(wait, key, nowMs + delay);
  }

  private arm(wait: AgentTaskWait, key: string, targetHostMs: number, leaseExpiresAtMs?: number): void {
    if (this.stopping.signal.aborted) return;
    this.clearTimer(key);
    if (leaseExpiresAtMs !== undefined) this.leaseTimerOwners.set(key, leaseExpiresAtMs);
    const remaining = Math.max(0, targetHostMs - this.now());
    const delay = Math.min(remaining, AgentWakeScheduler.MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      if (this.stopping.signal.aborted) return;
      if (targetHostMs > this.now()) {
        this.arm(wait, key, targetHostMs, leaseExpiresAtMs);
        return;
      }
      if (leaseExpiresAtMs !== undefined && this.leaseTimerOwners.get(key) === leaseExpiresAtMs) {
        this.leaseTimerOwners.delete(key);
      }
      this.timers.delete(key);
      this.fire(wait, leaseExpiresAtMs).catch(err => console.error(`[AgentWakeScheduler] Wake for ${ key } failed:`, err));
    }, delay);
    timer.unref?.();
    this.timers.set(key, timer);
  }

  private armLocalRetry(wait: AgentTaskWait, key: string, delayMs: number, leaseExpiresAtMs?: number): void {
    const retryWait = this.clockSkewPolicy.withoutDbClock(wait);
    this.arm(retryWait, key, this.now() + Math.max(0, delayMs), leaseExpiresAtMs);
  }

  cancel(jobId: string, taskIndex: number): void {
    const key = this.taskKey(jobId, taskIndex);
    this.bumpDeliveryGeneration(key);
    this.earlyClaimAttempts.delete(key);
    this.clearTimer(key);
    this.failedAttempts.delete(key);
    for (const attemptKey of [...this.failedAttempts.keys()]) {
      if (attemptKey.startsWith(`${ key }:`)) this.failedAttempts.delete(attemptKey);
    }
  }

  private taskKey(jobId: string, taskIndex: number): string {
    return `${ jobId }:${ taskIndex }`;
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
    const nowMs = this.now();
    const delay = this.clockSkewPolicy.leaseDelayMs(wait, nowMs);
    this.arm(wait, key, nowMs + delay, expiresAt);
  }

  private clearClaimLeaseIfOwned(jobId: string, taskIndex: number, claimedUntil: Date | null | undefined): void {
    if (!claimedUntil) return;
    const key = this.taskKey(jobId, taskIndex);
    if (this.leaseTimerOwners.get(key) !== claimedUntil.getTime()) return;
    this.clearTimer(key);
  }

  /**
   * Arm a one-shot lease-expiry timer for a claim inherited from a previous process.
   * The timer fires the wait once its lease lapses; deliver() then reclaims it.
   */
  private watchInheritedClaim(claimed: AgentTaskWait): void {
    if (this.stopping.signal.aborted || claimed.state !== 'claimed') return;
    const key = this.taskKey(claimed.jobId, claimed.taskIndex);
    if (this.timers.has(key)) return;
    // Start a delivery generation, as schedule() does, so deliver()'s generation guards match.
    this.bumpDeliveryGeneration(key);
    this.watchClaimLease(claimed, key, claimed.claimedUntil);
  }

  private async fire(wait: AgentTaskWait, reclaimedLeaseExpiresAtMs?: number): Promise<void> {
    const { jobId, taskIndex } = wait;
    const key = this.taskKey(jobId, taskIndex);
    const generation = this.deliveryGenerations.get(key) ?? 0;
    const deliveryKey = wait.waitId ?? key;
    const existing = this.deliveriesInFlight.get(deliveryKey);
    if (existing) {
      const canReclaimLease = reclaimedLeaseExpiresAtMs !== undefined && existing.leaseExpiresAtMs === reclaimedLeaseExpiresAtMs;
      if (!canReclaimLease) {
        this.refuseDuplicateWake(jobId, deliveryKey);
        return;
      }
    }
    const previous = existing;
    const inFlight: InFlightDelivery = {
      token:            Symbol('agent-wake-delivery'),
      leaseExpiresAtMs: null,
      active:           true,
      tookOwnership:    false,
    };
    this.deliveriesInFlight.set(deliveryKey, inFlight);
    let tookOwnership = false;
    try {
      tookOwnership = await this.deliver(wait, key, generation, inFlight, reclaimedLeaseExpiresAtMs);
    } catch (error) {
      console.warn(`[AgentWakeScheduler] Delivery for ${ key } failed:`, error);
      if (
        !inFlight.tookOwnership &&
        !this.stopping.signal.aborted &&
        this.deliveryGenerations.get(key) === generation &&
        !this.timers.has(key)
      ) {
        this.armLocalRetry(wait, key, AgentWakeScheduler.RETRY_DELAY_MS, reclaimedLeaseExpiresAtMs);
      }
    } finally {
      inFlight.active = false;
      if (this.deliveriesInFlight.get(deliveryKey)?.token === inFlight.token) {
        if (!tookOwnership && !inFlight.tookOwnership && previous?.active) {
          this.deliveriesInFlight.set(deliveryKey, previous);
        } else {
          this.deliveriesInFlight.delete(deliveryKey);
        }
      }
    }
  }

  private async deliver(
    wait: AgentTaskWait,
    key: string,
    generation: number,
    inFlight: InFlightDelivery,
    reclaimedLeaseExpiresAtMs?: number,
  ): Promise<boolean> {
    const { jobId, taskIndex } = wait;
    this.clearTimer(key);
    const signal = this.stopping.signal;
    try { await this.beforeClaim(signal) } catch (error: any) {
      if (error?.name === 'AbortError' || signal.aborted) return false;
      if (this.deliveryGenerations.get(key) !== generation) return false;
      // No durable claim or attempt has been spent while infrastructure is unavailable.
      this.armLocalRetry(wait, key, AgentWakeScheduler.RETRY_DELAY_MS, reclaimedLeaseExpiresAtMs);
      return false;
    }
    if (signal.aborted) return false;
    const claimed = await this.waits.claim(jobId, taskIndex, wait.waitId);
    if (!claimed) {
      if (wait.waitId && await this.waits.isConsumed?.(wait.waitId)) {
        this.refuseDuplicateWake(jobId, wait.waitId);
      } else if (!signal.aborted && this.deliveryGenerations.get(key) === generation) {
        // The host timer may fire before PostgreSQL's clock reaches wake_at or claimed_until
        // (notably under host/VM clock skew or after sleep). Re-arm locally in DB clock frame
        // instead of mutating durable wake_at.
        await this.rearmUnclaimedWait(wait, key, generation);
      }
      return false;
    }
    this.earlyClaimAttempts.delete(key);
    if (this.deliveryGenerations.get(key) !== generation) return false;
    if (signal.aborted) {
      await this.releaseAbortedClaim(claimed);
      return false;
    }
    if (claimed.claimedUntil && await this.waits.ownsClaim?.(jobId, taskIndex, claimed.claimedUntil, claimed.waitId) === false) return false;
    if (this.deliveryGenerations.get(key) !== generation) return false;
    if (signal.aborted) {
      await this.releaseAbortedClaim(claimed);
      return false;
    }
    inFlight.tookOwnership = true;
    inFlight.leaseExpiresAtMs = claimed.claimedUntil && Number.isFinite(claimed.claimedUntil.getTime())
      ? claimed.claimedUntil.getTime()
      : null;
    this.watchClaimLease(claimed, key, claimed.claimedUntil);
    let delivered = false;
    try {
      delivered = (await this.wake(claimed)) !== false;
    } catch (error) {
      console.warn(`[AgentWakeScheduler] Wake for ${ key } threw; releasing it for retry:`, error);
    }
    // Attempts are counted per wait, so a new wait for the task starts fresh.
    const attemptKey = claimed.waitId ? `${ key }:${ claimed.waitId }` : key;
    if (delivered) {
      const completed = claimed.claimedUntil
        ? await this.waits.completeClaim(jobId, taskIndex, claimed.claimedUntil, claimed.waitId)
        : false;
      if (completed) {
        this.clearClaimLeaseIfOwned(jobId, taskIndex, claimed.claimedUntil);
        this.failedAttempts.delete(key);
        this.failedAttempts.delete(attemptKey);
      }
      return true;
    }
    // A claimed wake that was not delivered must go back on the schedule;
    // keeping it claimed strands the parked task with nothing left to wake it.
    const attempts = (this.failedAttempts.get(attemptKey) ?? 0) + 1;
    const retryDelayMs = Math.min(AgentWakeScheduler.RETRY_DELAY_MS * attempts, AgentWakeScheduler.MAX_RETRY_DELAY_MS);
    const retryAt = new Date(this.now() + retryDelayMs);
    const released = claimed.claimedUntil
      ? await this.waits.release(jobId, taskIndex, retryAt, claimed.claimedUntil, claimed.waitId, retryDelayMs)
      : null;
    if (released) {
      this.clearClaimLeaseIfOwned(jobId, taskIndex, claimed.claimedUntil);
      this.failedAttempts.set(attemptKey, attempts);
      if (retryDelayMs === AgentWakeScheduler.MAX_RETRY_DELAY_MS && AgentWakeScheduler.RETRY_DELAY_MS * (attempts - 1) < retryDelayMs) {
        console.warn(`[AgentWakeScheduler] Wake for ${ key } deferred ${ attempts } times; retrying wait ${ claimed.waitId ?? '' } every ${ retryDelayMs / 1000 }s until it is delivered.`);
      }
      if (!signal.aborted && this.deliveryGenerations.get(key) === generation) this.schedule(released);
    }
    return true;
  }

  private async releaseAbortedClaim(claimed: AgentTaskWait): Promise<void> {
    if (!claimed.claimedUntil) return;
    try {
      await this.waits.release(claimed.jobId, claimed.taskIndex, claimed.wakeAt, claimed.claimedUntil, claimed.waitId);
    } catch (error) {
      console.warn(`[AgentWakeScheduler] Failed to release aborted claim for ${ this.taskKey(claimed.jobId, claimed.taskIndex) }:`, error);
    }
  }

  private refuseDuplicateWake(jobId: string, waitId: string): void {
    console.warn(`[AgentWait] duplicate wake refused job=${ jobId } wait=${ waitId }`);
  }

  private nextEarlyClaimBackoffMs(key: string): number {
    const attempt = (this.earlyClaimAttempts.get(key) ?? 0) + 1;
    this.earlyClaimAttempts.set(key, attempt);
    return this.clockSkewPolicy.earlyClaimBackoffMs(attempt);
  }

  private async rearmUnclaimedWait(wait: AgentTaskWait, key: string, generation: number): Promise<void> {
    const { jobId, taskIndex } = wait;
    if (this.stopping.signal.aborted || this.deliveryGenerations.get(key) !== generation) return;
    const current = await (this.waits.current?.(jobId, taskIndex) ?? this.waits.pending?.(jobId, taskIndex) ?? null);
    if (this.stopping.signal.aborted || this.deliveryGenerations.get(key) !== generation) return;
    if (!current) return;

    if (current.state === 'claimed') {
      const claimedUntilMs = current.claimedUntil && Number.isFinite(current.claimedUntil.getTime())
        ? current.claimedUntil.getTime()
        : undefined;
      const dbRemaining = this.clockSkewPolicy.claimedDbRemainingMs(current);
      const delay = claimedUntilMs !== undefined && dbRemaining !== null && dbRemaining > 0
        ? dbRemaining + this.clockSkewPolicy.skewCushionMs
        : this.nextEarlyClaimBackoffMs(key);
      this.arm(current, key, this.now() + delay, claimedUntilMs);
      return;
    }

    if (current.state !== 'scheduled') return;
    if (wait.waitId && current.waitId && current.waitId !== wait.waitId) {
      this.schedule(current);
      return;
    }

    const dbRemaining = this.clockSkewPolicy.wakeDbRemainingMs(current);
    const delay = dbRemaining !== null && dbRemaining > 0
      ? dbRemaining + this.clockSkewPolicy.skewCushionMs
      : this.nextEarlyClaimBackoffMs(key);
    this.arm(current, key, this.now() + delay);
  }
}
