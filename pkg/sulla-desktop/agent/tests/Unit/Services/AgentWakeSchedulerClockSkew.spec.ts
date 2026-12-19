// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentTaskWaitRepository, type AgentTaskWait } from '../../../app/Repositories/AgentTaskWaitRepository';
import { AgentWakeScheduler } from '../../../services/AgentWakeScheduler';

/**
 * Simulated PostgreSQL wait store whose clock is independent of host `Date.now()`.
 * Projects `dbNow`, `remainingMs`, and `claimedRemainingMs` in the DB clock frame
 * just like `AgentTaskWaitRepository.WAIT_COLUMNS`.
 */
class SkewedDbWaitRepository {
  private readonly waits = new Map<string, AgentTaskWait>();
  readonly claimCalls:    { jobId: string; taskIndex: number; waitId?: string; dbNowMs: number }[] = [];
  readonly scheduleCalls: AgentTaskWait[] = [];
  private dbNowMs:        number;

  constructor(initialDbNowMs: number) {
    this.dbNowMs = initialDbNowMs;
  }

  get dbNow(): number {
    return this.dbNowMs;
  }

  advanceDb(ms: number): void {
    this.dbNowMs += ms;
  }

  setDbNow(ms: number): void {
    this.dbNowMs = ms;
  }

  private key(jobId: string, taskIndex: number): string {
    return `${ jobId }:${ taskIndex }`;
  }

  private project(row: AgentTaskWait): AgentTaskWait {
    const remainingMs = Math.max(0, Math.ceil(row.wakeAt.getTime() - this.dbNowMs));
    const claimedRemainingMs = row.claimedUntil
      ? Math.max(0, Math.ceil(row.claimedUntil.getTime() - this.dbNowMs))
      : undefined;

    return {
      ...row,
      dbNow: new Date(this.dbNowMs),
      remainingMs,
      ...(claimedRemainingMs !== undefined ? { claimedRemainingMs } : {}),
    };
  }

  put(wait: AgentTaskWait): AgentTaskWait {
    this.waits.set(this.key(wait.jobId, wait.taskIndex), { ...wait });
    return this.project(wait);
  }

  raw(jobId: string, taskIndex: number): AgentTaskWait | undefined {
    return this.waits.get(this.key(jobId, taskIndex));
  }

  schedule(wait: AgentTaskWait, options?: { delayMs?: number }): Promise<AgentTaskWait> {
    this.scheduleCalls.push(wait);
    const wakeAt = options?.delayMs && options.delayMs > 0
      ? new Date(this.dbNowMs + options.delayMs)
      : wait.wakeAt;
    const stored: AgentTaskWait = {
      ...wait,
      wakeAt,
      state:        'scheduled',
      claimedUntil: null,
    };

    this.waits.set(this.key(wait.jobId, wait.taskIndex), stored);
    return Promise.resolve(this.project(stored));
  }

  scheduled(): Promise<AgentTaskWait[]> {
    return Promise.resolve(Array.from(this.waits.values())
      .filter(wait => wait.state === 'scheduled' ||
        (wait.state === 'claimed' && wait.claimedUntil != null && wait.claimedUntil.getTime() <= this.dbNowMs))
      .map(wait => this.project(wait)));
  }

  current(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const row = this.waits.get(this.key(jobId, taskIndex));
    if (!row || !['scheduled', 'claimed'].includes(row.state)) return Promise.resolve(null);
    return Promise.resolve(this.project(row));
  }

  pending(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const row = this.waits.get(this.key(jobId, taskIndex));
    if (row?.state !== 'scheduled') return Promise.resolve(null);
    return Promise.resolve(this.project(row));
  }

  claim(jobId: string, taskIndex: number, waitId?: string): Promise<AgentTaskWait | null> {
    this.claimCalls.push({
      jobId,
      taskIndex,
      waitId,
      dbNowMs: this.dbNowMs,
    });
    const key = this.key(jobId, taskIndex);
    const row = this.waits.get(key);
    if (!row) return Promise.resolve(null);
    if (waitId && row.waitId !== waitId) return Promise.resolve(null);
    if (row.wakeAt.getTime() > this.dbNowMs) return Promise.resolve(null);
    const leaseExpired = row.state === 'claimed' && row.claimedUntil != null && row.claimedUntil.getTime() <= this.dbNowMs;
    if (row.state !== 'scheduled' && !leaseExpired) return Promise.resolve(null);
    const claimed: AgentTaskWait = {
      ...row,
      state:        'claimed',
      claimedUntil: new Date(this.dbNowMs + AgentTaskWaitRepository.CLAIM_LEASE_MS),
    };

    this.waits.set(key, claimed);
    return Promise.resolve(this.project(claimed));
  }

  isConsumed(waitId: string): Promise<boolean> {
    return Promise.resolve(Array.from(this.waits.values()).some(row => row.waitId === waitId && row.state === 'consumed'));
  }

  ownsClaim(jobId: string, taskIndex: number, claimedUntil: Date, waitId?: string): Promise<boolean> {
    const row = this.waits.get(this.key(jobId, taskIndex));
    if (row?.state !== 'claimed') return Promise.resolve(false);
    if (waitId && row.waitId !== waitId) return Promise.resolve(false);
    return Promise.resolve(row.claimedUntil?.getTime() === claimedUntil.getTime());
  }

  completeClaim(jobId: string, taskIndex: number, claimedUntil: Date, waitId?: string): Promise<boolean> {
    const key = this.key(jobId, taskIndex);
    const row = this.waits.get(key);
    if (row?.state !== 'claimed' || row.claimedUntil?.getTime() !== claimedUntil.getTime()) return Promise.resolve(false);
    if (waitId && row.waitId !== waitId) return Promise.resolve(false);
    this.waits.set(key, {
      ...row,
      state:        'consumed',
      claimedUntil: null,
    });
    return Promise.resolve(true);
  }

  release(
    jobId: string,
    taskIndex: number,
    wakeAt: Date,
    claimedUntil: Date,
    waitId?: string,
    delayMs?: number,
  ): Promise<AgentTaskWait | null> {
    const key = this.key(jobId, taskIndex);
    const row = this.waits.get(key);
    if (row?.state !== 'claimed' || row.claimedUntil?.getTime() !== claimedUntil.getTime()) return Promise.resolve(null);
    if (waitId && row.waitId !== waitId) return Promise.resolve(null);
    const nextWakeAt = delayMs && delayMs > 0 ? new Date(this.dbNowMs + delayMs) : wakeAt;
    const released: AgentTaskWait = {
      ...row,
      state:        'scheduled',
      wakeAt:       nextWakeAt,
      claimedUntil: null,
    };

    this.waits.set(key, released);
    return Promise.resolve(this.project(released));
  }
}

describe('AgentWakeScheduler clock-skew resilience (Story A)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Story: A parked manager on agents/wait wakes once at the true PostgreSQL deadline when the host clock is +5s ahead
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: host-ahead clock firing early, failing claim(), and deferring wake_at forward by +30s in a loop
  it('fires once at the true DB deadline when host wall clock is +5s ahead of PostgreSQL', async() => {
    vi.useFakeTimers();
    const dbStartMs = 1_000_000;
    const hostOffsetMs = 5_000;
    let elapsedMs = 0;
    const hostClock = () => dbStartMs + hostOffsetMs + elapsedMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const scheduled = await repo.schedule({
      waitId:    'wait-host-ahead',
      jobId:     'job-host-ahead',
      taskIndex: 0,
      wakeAt:    new Date(hostClock() + 10_000),
      reason:    'check PR',
      state:     'scheduled',
    }, { delayMs: 10_000 });
    const originalWakeAtMs = scheduled.wakeAt.getTime();
    const wake = vi.fn(() => Promise.resolve(true));
    const scheduler = new AgentWakeScheduler(repo as any, wake, hostClock);

    const advanceBoth = async(ms: number) => {
      elapsedMs += ms;
      repo.advanceDb(ms);
      await vi.advanceTimersByTimeAsync(ms);
    };

    scheduler.schedule(scheduled);

    // At +5s (when host clock equals DB wake_at), timer must NOT fire early.
    await advanceBoth(5_000);
    expect(repo.claimCalls).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();

    // Right before the DB deadline + 25ms skew cushion, still armed.
    await advanceBoth(5_000 + AgentWakeScheduler.SKEW_CUSHION_MS - 1);
    expect(repo.claimCalls).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();

    // Crossing DB deadline + skew cushion claims cleanly on the very first attempt.
    await advanceBoth(1);
    expect(repo.claimCalls).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repo.raw('job-host-ahead', 0)?.state).toBe('consumed');
    expect(repo.raw('job-host-ahead', 0)?.wakeAt.getTime()).toBe(originalWakeAtMs);
    scheduler.stop();
  });

  // Story: A parked manager on agents/wait wakes promptly when the host clock is -5s behind PostgreSQL
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: host-behind clock adding +5s of extra latency because timer used wakeAt - hostNow
  it('fires at the true DB deadline rather than 5s late when host wall clock is -5s behind PostgreSQL', async() => {
    vi.useFakeTimers();
    const dbStartMs = 2_000_000;
    const hostOffsetMs = -5_000;
    let elapsedMs = 0;
    const hostClock = () => dbStartMs + hostOffsetMs + elapsedMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const scheduled = await repo.schedule({
      waitId:    'wait-host-behind',
      jobId:     'job-host-behind',
      taskIndex: 0,
      wakeAt:    new Date(hostClock() + 10_000),
      reason:    'check deploy',
      state:     'scheduled',
    }, { delayMs: 10_000 });
    const wake = vi.fn(() => Promise.resolve(true));
    const scheduler = new AgentWakeScheduler(repo as any, wake, hostClock);

    const advanceBoth = async(ms: number) => {
      elapsedMs += ms;
      repo.advanceDb(ms);
      await vi.advanceTimersByTimeAsync(ms);
    };

    scheduler.schedule(scheduled);

    await advanceBoth(10_000 + AgentWakeScheduler.SKEW_CUSHION_MS - 1);
    expect(wake).not.toHaveBeenCalled();

    await advanceBoth(1);
    expect(repo.claimCalls).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repo.raw('job-host-behind', 0)?.state).toBe('consumed');
    scheduler.stop();
  });

  // Story: Dynamic clock drift causing an early claim() miss re-arms locally in DB clock frame without mutating durable wake_at
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: early claim() returning null triggering a +30s durable wake_at deferral loop
  it('re-arms locally on dynamic drift without mutating wake_at and fires once DB catches up', async() => {
    vi.useFakeTimers();
    const dbStartMs = 3_000_000;
    let hostNowMs = dbStartMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const scheduled = await repo.schedule({
      waitId:    'wait-drift',
      jobId:     'job-drift',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs + 10_000),
      reason:    'poll build',
      state:     'scheduled',
    }, { delayMs: 10_000 });
    const originalWakeAtMs = scheduled.wakeAt.getTime();
    const wake = vi.fn(() => Promise.resolve(true));
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => hostNowMs);

    scheduler.schedule(scheduled);

    // Host advances 10_025ms, but DB clock drifted slower and only advanced 9_800ms (200ms still remaining in DB).
    hostNowMs += 10_025;
    repo.advanceDb(9_800);
    await vi.advanceTimersByTimeAsync(10_025);

    expect(repo.claimCalls).toHaveLength(1);
    expect(wake).not.toHaveBeenCalled();
    // Crucial: durable wake_at MUST remain untouched (never pushed +30s forward).
    expect(repo.raw('job-drift', 0)?.wakeAt.getTime()).toBe(originalWakeAtMs);
    expect(repo.raw('job-drift', 0)?.state).toBe('scheduled');
    expect(repo.scheduleCalls).toHaveLength(1);

    // Re-armed locally for 200ms remaining + 25ms cushion = 225ms (NOT 30_000ms).
    hostNowMs += 224;
    repo.advanceDb(224);
    await vi.advanceTimersByTimeAsync(224);
    expect(wake).not.toHaveBeenCalled();

    hostNowMs += 1;
    repo.advanceDb(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(repo.claimCalls).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repo.raw('job-drift', 0)?.state).toBe('consumed');
    expect(repo.raw('job-drift', 0)?.wakeAt.getTime()).toBe(originalWakeAtMs);
    scheduler.stop();
  });

  // Story: A claimed wake whose lease timer fires early under skew re-arms locally against claimed_remaining_ms and reclaims when the lease expires
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: early lease reclaim failing because pending() ignores state='claimed' or dropping the lease watcher
  it('re-arms locally when a claimed lease timer wakes early under skew and reclaims at true lease expiry', async() => {
    vi.useFakeTimers();
    const dbStartMs = 4_000_000;
    let hostNowMs = dbStartMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const dueWait = repo.put({
      waitId:    'wait-claimed-skew',
      jobId:     'job-claimed-skew',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs - 1_000),
      reason:    'hung then reclaimed',
      state:     'scheduled',
    });

    const wake = vi.fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>(() => {}))
      .mockResolvedValueOnce(true);
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => hostNowMs);

    scheduler.schedule(dueWait);
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repo.raw('job-claimed-skew', 0)?.state).toBe('claimed');

    // Lease timer fires at CLAIM_LEASE_MS + 25ms host time, while DB lagged 400ms behind.
    const firstLeaseWaitMs = AgentTaskWaitRepository.CLAIM_LEASE_MS + AgentWakeScheduler.SKEW_CUSHION_MS;
    hostNowMs += firstLeaseWaitMs;
    repo.advanceDb(AgentTaskWaitRepository.CLAIM_LEASE_MS - 400);
    await vi.advanceTimersByTimeAsync(firstLeaseWaitMs);

    // Claim missed because DB still has 400ms left on claimed_until; scheduler queries current() and re-arms for 425ms.
    expect(repo.claimCalls).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);

    hostNowMs += 424;
    repo.advanceDb(424);
    await vi.advanceTimersByTimeAsync(424);
    expect(wake).toHaveBeenCalledTimes(1);

    hostNowMs += 1;
    repo.advanceDb(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(repo.claimCalls).toHaveLength(3);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(repo.raw('job-claimed-skew', 0)?.state).toBe('consumed');
    scheduler.stop();
  });

  // Story: A hung wake promise is reclaimed when its lease expires while duplicate non-lease wakes for the same waitId are still refused
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: duplicate non-lease fires bypassing deliveriesInFlight, or hung deliveries blocking legitimate lease expiry reclaim
  it('refuses duplicate non-lease wakes while in flight yet allows reclaim when the matching lease expires', async() => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbStartMs = 5_000_000;
    let hostNowMs = dbStartMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const dueWait = repo.put({
      waitId:    'wait-hung-dup',
      jobId:     'job-hung-dup',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs - 1_000),
      reason:    'hung delivery',
      state:     'scheduled',
    });

    const wake = vi.fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>(() => {}))
      .mockResolvedValueOnce(true);
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => hostNowMs);

    scheduler.schedule(dueWait);
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);

    // Duplicate non-lease trigger for the same waitId while first delivery is still in flight must be refused.
    await (scheduler as any).fire(dueWait);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate wake refused'));

    // Duplicate trigger with a mismatched lease timestamp must also be refused.
    await (scheduler as any).fire(dueWait, repo.raw('job-hung-dup', 0)!.claimedUntil!.getTime() - 1);
    expect(wake).toHaveBeenCalledTimes(1);

    // When the real lease expires, the scheduler's lease timer reclaims and delivers once.
    const leaseDelayMs = AgentTaskWaitRepository.CLAIM_LEASE_MS + AgentWakeScheduler.SKEW_CUSHION_MS;
    hostNowMs += leaseDelayMs;
    repo.advanceDb(leaseDelayMs);
    await vi.advanceTimersByTimeAsync(leaseDelayMs);

    expect(wake).toHaveBeenCalledTimes(2);
    expect(repo.raw('job-hung-dup', 0)?.state).toBe('consumed');
    scheduler.stop();
  });

  // Story: When beforeClaim fails transiently, the local retry strips stale DB clock metadata so retries honor the 30s host backoff
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: armLocalRetry keeping stale dbNow/remainingMs and mis-timing retries or passing stale metadata downstream
  it('strips stale DB clock metadata when beforeClaim fails and retries cleanly after RETRY_DELAY_MS', async() => {
    vi.useFakeTimers();
    const dbStartMs = 6_000_000;
    let hostNowMs = dbStartMs + 5_000;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const scheduled = await repo.schedule({
      waitId:    'wait-before-claim',
      jobId:     'job-before-claim',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs + 1_000),
      reason:    'vault booting',
      state:     'scheduled',
    }, { delayMs: 1_000 });

    const beforeClaim = vi.fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('vault unavailable'))
      .mockResolvedValue(undefined);
    const wake = vi.fn(() => Promise.resolve(true));
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => hostNowMs, beforeClaim);
    const fireSpy = vi.spyOn(scheduler as any, 'fire');

    scheduler.schedule(scheduled);

    // First fire happens at 1_025ms DB delay; beforeClaim fails before any DB claim is spent.
    hostNowMs += 1_025;
    repo.advanceDb(1_025);
    await vi.advanceTimersByTimeAsync(1_025);
    expect(beforeClaim).toHaveBeenCalledTimes(1);
    expect(repo.claimCalls).toHaveLength(0);
    expect(wake).not.toHaveBeenCalled();

    // Retry must wait the full 30_000ms local retry delay (not re-fire after 1_025ms).
    hostNowMs += AgentWakeScheduler.RETRY_DELAY_MS - 1;
    repo.advanceDb(AgentWakeScheduler.RETRY_DELAY_MS - 1);
    await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RETRY_DELAY_MS - 1);
    expect(beforeClaim).toHaveBeenCalledTimes(1);

    hostNowMs += 1;
    repo.advanceDb(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(beforeClaim).toHaveBeenCalledTimes(2);
    expect(fireSpy).toHaveBeenCalledTimes(2);

    const retryWaitArg = fireSpy.mock.calls[1][0] as AgentTaskWait;
    expect('dbNow' in retryWaitArg).toBe(false);
    expect('remainingMs' in retryWaitArg).toBe(false);
    expect('claimedRemainingMs' in retryWaitArg).toBe(false);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repo.raw('job-before-claim', 0)?.state).toBe('consumed');
    scheduler.stop();
  });

  // Story: When a newer waitId replaces an earlier wait in Postgres, rearmUnclaimedWait schedules the replacement and resets early-claim backoff
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: stale waitId retrying forever or carrying elevated backoff onto the replacement wait
  it('calls schedule() and resets early-claim backoff when a replacement waitId is discovered', async() => {
    vi.useFakeTimers();
    const dbStartMs = 7_000_000;
    let hostNowMs = dbStartMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);

    // Simulate sub-ms early-claim misses (remainingMs = 0 while claim still returns null twice) to build up backoff.
    let missCount = 2;
    const baseClaim = repo.claim.bind(repo);
    vi.spyOn(repo, 'claim').mockImplementation(async(jobId, taskIndex, waitId) => {
      if (waitId === 'wait-old' && missCount > 0) {
        missCount--;
        return null;
      }
      return baseClaim(jobId, taskIndex, waitId);
    });

    const oldWait = repo.put({
      waitId:    'wait-old',
      jobId:     'job-replace',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs),
      reason:    'first wait',
      state:     'scheduled',
    });
    const wake = vi.fn<(_wait: AgentTaskWait) => Promise<boolean>>(() => Promise.resolve(true));
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => hostNowMs);
    const scheduleSpy = vi.spyOn(scheduler, 'schedule');

    scheduler.schedule(oldWait);

    // Miss #1 -> backoff 250ms; Miss #2 -> backoff 500ms.
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).not.toHaveBeenCalled();
    hostNowMs += 250;
    await vi.advanceTimersByTimeAsync(250);
    expect(wake).not.toHaveBeenCalled();

    // Replace the durable row with a newer waitId before Miss #2's 500ms timer fires.
    repo.put({
      waitId:    'wait-new',
      jobId:     'job-replace',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs + 5_500),
      reason:    'replacement wait',
      state:     'scheduled',
    });

    hostNowMs += 500;
    repo.advanceDb(500);
    await vi.advanceTimersByTimeAsync(500);

    // rearmUnclaimedWait sees wait-new !== wait-old and calls schedule(current), resetting backoff.
    expect(scheduleSpy).toHaveBeenCalledTimes(2);
    expect(scheduleSpy.mock.calls[1][0]).toMatchObject({ waitId: 'wait-new' });
    expect((scheduler as any).earlyClaimAttempts.has('job-replace:0')).toBe(false);
    expect(wake).not.toHaveBeenCalled();

    // Replacement wait fires cleanly at its DB remaining time (5_000ms + 25ms cushion).
    hostNowMs += 5_025;
    repo.advanceDb(5_025);
    await vi.advanceTimersByTimeAsync(5_025);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0][0]).toMatchObject({
      waitId: 'wait-new',
      reason: 'replacement wait',
    });
    expect(repo.raw('job-replace', 0)?.state).toBe('consumed');
    scheduler.stop();
  });

  // Story: Stopping the scheduler while a claim or ownsClaim check is in flight releases the claimed wait immediately without pushing wake_at forward
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 R-2 releaseAbortedClaim)
  // Catches: stop() aborting between claim()/ownsClaim() and wake(), stranding the wait row in state='claimed' for the 5-minute lease window
  it('releases an aborted claim without delayMs when stop() interrupts between claim() and wake() or between ownsClaim() and wake()', async() => {
    vi.useFakeTimers();
    const dbStartMs = 8_000_000;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const originalWakeAt = new Date(dbStartMs - 500);
    const wait1 = repo.put({
      waitId:    'wait-abort-after-claim',
      jobId:     'job-abort-claim',
      taskIndex: 0,
      wakeAt:    originalWakeAt,
      reason:    'shutdown mid-claim',
      state:     'scheduled',
    });
    const baseClaim = repo.claim.bind(repo);
    let resolveClaimGate!: () => void;
    const claimGate = new Promise<void>((resolve) => { resolveClaimGate = resolve });
    const claimSpy = vi.spyOn(repo, 'claim').mockImplementationOnce(async(jobId, taskIndex, waitId) => {
      const claimed = await baseClaim(jobId, taskIndex, waitId);
      await claimGate;
      return claimed;
    });
    const releaseSpy = vi.spyOn(repo, 'release');
    const wake = vi.fn(() => Promise.resolve(true));
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => dbStartMs);

    scheduler.schedule(wait1);
    await vi.advanceTimersByTimeAsync(0);
    expect(claimSpy).toHaveBeenCalledTimes(1);
    const claimedAfterClaim = repo.raw('job-abort-claim', 0)!;
    expect(claimedAfterClaim.state).toBe('claimed');

    // Abort scheduler before claim() resolves -> must release immediately with original wakeAt and NO delayMs.
    scheduler.stop();
    resolveClaimGate();
    await Promise.resolve();
    await Promise.resolve();

    expect(wake).not.toHaveBeenCalled();
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(
      'job-abort-claim',
      0,
      originalWakeAt,
      claimedAfterClaim.claimedUntil,
      'wait-abort-after-claim',
    );
    expect(releaseSpy.mock.calls[0]).toHaveLength(5);
    expect(repo.raw('job-abort-claim', 0)?.state).toBe('scheduled');
    expect(repo.raw('job-abort-claim', 0)?.wakeAt.getTime()).toBe(originalWakeAt.getTime());

    // Now test stop() interrupting between ownsClaim() and wake().
    const wait2 = repo.put({
      waitId:    'wait-abort-after-owns',
      jobId:     'job-abort-owns',
      taskIndex: 0,
      wakeAt:    originalWakeAt,
      reason:    'shutdown mid-ownsClaim',
      state:     'scheduled',
    });
    const baseOwnsClaim = repo.ownsClaim.bind(repo);
    let resolveOwnsGate!: () => void;
    const ownsGate = new Promise<void>((resolve) => { resolveOwnsGate = resolve });
    vi.spyOn(repo, 'ownsClaim').mockImplementationOnce(async(jobId, taskIndex, claimedUntil, waitId) => {
      const owns = await baseOwnsClaim(jobId, taskIndex, claimedUntil, waitId);
      await ownsGate;
      return owns;
    });
    releaseSpy.mockClear();
    const scheduler2 = new AgentWakeScheduler(repo as any, wake, () => dbStartMs);

    scheduler2.schedule(wait2);
    await vi.advanceTimersByTimeAsync(0);
    const claimedAfterOwns = repo.raw('job-abort-owns', 0)!;
    expect(claimedAfterOwns.state).toBe('claimed');

    scheduler2.stop();
    resolveOwnsGate();
    await Promise.resolve();
    await Promise.resolve();

    expect(wake).not.toHaveBeenCalled();
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledWith(
      'job-abort-owns',
      0,
      originalWakeAt,
      claimedAfterOwns.claimedUntil,
      'wait-abort-after-owns',
    );
    expect(releaseSpy.mock.calls[0]).toHaveLength(5);
    expect(repo.raw('job-abort-owns', 0)?.state).toBe('scheduled');
    expect(repo.raw('job-abort-owns', 0)?.wakeAt.getTime()).toBe(originalWakeAt.getTime());
  });

  // Story: When cancel() or schedule() supersedes an in-flight claim before abort, the stale delivery does not call release() on the superseded generation
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 R-2 generation guard)
  // Catches: stale aborted delivery releasing a wait after cancel() or replacement schedule() already bumped delivery generation
  it('does not call release() when cancel() or schedule() bumps generation before stop()', async() => {
    vi.useFakeTimers();
    const dbStartMs = 9_000_000;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const baseClaim = repo.claim.bind(repo);
    const releaseSpy = vi.spyOn(repo, 'release');
    const wake = vi.fn(() => Promise.resolve(true));

    // Case 1: cancel() bumps generation before stop()
    const waitCancel = repo.put({
      waitId:    'wait-gen-cancel',
      jobId:     'job-gen-cancel',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs - 100),
      reason:    'cancelled mid-claim',
      state:     'scheduled',
    });
    let resolveCancelGate!: () => void;
    const cancelGate = new Promise<void>((resolve) => { resolveCancelGate = resolve });
    vi.spyOn(repo, 'claim').mockImplementationOnce(async(jobId, taskIndex, waitId) => {
      const claimed = await baseClaim(jobId, taskIndex, waitId);
      await cancelGate;
      return claimed;
    });
    const scheduler1 = new AgentWakeScheduler(repo as any, wake, () => dbStartMs);
    scheduler1.schedule(waitCancel);
    await vi.advanceTimersByTimeAsync(0);

    scheduler1.cancel('job-gen-cancel', 0);
    scheduler1.stop();
    resolveCancelGate();
    await Promise.resolve();
    await Promise.resolve();

    expect(releaseSpy).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();

    // Case 2: schedule() bumps generation before stop()
    const waitResched = repo.put({
      waitId:    'wait-gen-resched-1',
      jobId:     'job-gen-resched',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs - 100),
      reason:    'superseded mid-claim',
      state:     'scheduled',
    });
    let resolveReschedGate!: () => void;
    const reschedGate = new Promise<void>((resolve) => { resolveReschedGate = resolve });
    vi.spyOn(repo, 'claim').mockImplementationOnce(async(jobId, taskIndex, waitId) => {
      const claimed = await baseClaim(jobId, taskIndex, waitId);
      await reschedGate;
      return claimed;
    });
    const scheduler2 = new AgentWakeScheduler(repo as any, wake, () => dbStartMs);
    scheduler2.schedule(waitResched);
    await vi.advanceTimersByTimeAsync(0);

    scheduler2.schedule({
      ...waitResched,
      waitId: 'wait-gen-resched-2',
      wakeAt: new Date(dbStartMs + 60_000),
    });
    scheduler2.stop();
    resolveReschedGate();
    await Promise.resolve();
    await Promise.resolve();

    expect(releaseSpy).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();
  });

  // Story: When a lease-reclaim attempt fails before taking claim ownership, the active previous in-flight delivery entry is restored so duplicate non-lease wakes remain refused
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (PR #4129 nice-to-have #1 InFlightDelivery dedupe restore)
  // Catches: failed lease-reclaim deleting the still-active previous deliveriesInFlight entry and letting a duplicate non-lease wake slip through
  it('restores the active previous in-flight delivery when a lease-reclaim attempt fails before taking ownership (claim null or beforeClaim throw)', async() => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dbStartMs = 10_000_000;
    let hostNowMs = dbStartMs;
    const repo = new SkewedDbWaitRepository(dbStartMs);
    const dueWait = repo.put({
      waitId:    'wait-dedupe-restore',
      jobId:     'job-dedupe-restore',
      taskIndex: 0,
      wakeAt:    new Date(dbStartMs - 1_000),
      reason:    'hung with failed reclaim attempts',
      state:     'scheduled',
    });

    let failBeforeClaimOnce = false;
    const beforeClaim = vi.fn(() => {
      if (failBeforeClaimOnce) {
        failBeforeClaimOnce = false;
        return Promise.reject(new Error('transient readiness outage'));
      }
      return Promise.resolve();
    });
    const wake = vi.fn<() => Promise<boolean>>()
      .mockImplementationOnce(() => new Promise<boolean>(() => {}))
      .mockResolvedValueOnce(true);
    const scheduler = new AgentWakeScheduler(repo as any, wake, () => hostNowMs, beforeClaim);

    // Start first delivery; wake hangs while holding the lease.
    scheduler.schedule(dueWait);
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    const firstLeaseExpiresAtMs = repo.raw('job-dedupe-restore', 0)!.claimedUntil!.getTime();

    // Attempt 1: Lease reclaim fires while DB still has 500ms left on claimed_until -> claim() returns null.
    const firstLeaseWaitMs = AgentTaskWaitRepository.CLAIM_LEASE_MS + AgentWakeScheduler.SKEW_CUSHION_MS;
    hostNowMs += firstLeaseWaitMs;
    repo.advanceDb(AgentTaskWaitRepository.CLAIM_LEASE_MS - 500);
    await vi.advanceTimersByTimeAsync(firstLeaseWaitMs);
    expect(repo.claimCalls).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);

    // Previous in-flight delivery must have been restored: a non-lease duplicate fire is still refused.
    await (scheduler as any).fire(dueWait);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate wake refused'));
    expect(repo.claimCalls).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);

    // Attempt 2: Lease reclaim fires at DB lease expiry, but beforeClaim throws transiently before claim().
    warn.mockClear();
    failBeforeClaimOnce = true;
    hostNowMs += 525;
    repo.advanceDb(525);
    await vi.advanceTimersByTimeAsync(525);
    expect(repo.claimCalls).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);

    // Previous in-flight delivery must STILL be restored after beforeClaim threw: duplicate non-lease fire refused.
    await (scheduler as any).fire(dueWait);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate wake refused'));
    expect(repo.claimCalls).toHaveLength(2);
    expect(wake).toHaveBeenCalledTimes(1);

    // Matching lease reclaim retry after RETRY_DELAY_MS still owns the right leaseExpiresAtMs and succeeds once.
    expect((scheduler as any).deliveriesInFlight.get('wait-dedupe-restore')?.leaseExpiresAtMs).toBe(firstLeaseExpiresAtMs);
    hostNowMs += AgentWakeScheduler.RETRY_DELAY_MS;
    repo.advanceDb(AgentWakeScheduler.RETRY_DELAY_MS);
    await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RETRY_DELAY_MS);
    expect(repo.claimCalls).toHaveLength(3);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(repo.raw('job-dedupe-restore', 0)?.state).toBe('consumed');
    scheduler.stop();
  });
});
