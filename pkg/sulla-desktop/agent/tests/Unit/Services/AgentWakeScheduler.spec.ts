// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { AgentTaskWaitRepository, type AgentTaskWait } from '../../../app/Repositories/AgentTaskWaitRepository';
import { AgentWakeScheduler } from '../../../services/AgentWakeScheduler';

class MemoryWaitRepository {
  private readonly waits = new Map<string, AgentTaskWait>();

  constructor(wait: AgentTaskWait | AgentTaskWait[], private readonly now = () => Date.now()) {
    for (const row of Array.isArray(wait) ? wait : [wait]) this.waits.set(this.key(row.jobId, row.taskIndex), row);
  }

  private key(jobId: string, taskIndex: number): string { return `${ jobId }:${ taskIndex }`; }

  row(jobId: string, taskIndex: number): AgentTaskWait | undefined { return this.waits.get(this.key(jobId, taskIndex)); }

  async scheduled(): Promise<AgentTaskWait[]> {
    return Array.from(this.waits.values()).filter(wait => wait.state === 'scheduled' ||
      (wait.state === 'claimed' && wait.claimedUntil != null && wait.claimedUntil.getTime() <= this.now()));
  }

  async claim(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    const leaseExpired = wait?.state === 'claimed' && wait.claimedUntil != null && wait.claimedUntil.getTime() <= this.now();
    if (!wait || (wait.state !== 'scheduled' && !leaseExpired)) return null;
    const claimed = { ...wait, state: 'claimed' as const, claimedUntil: new Date(this.now() + AgentTaskWaitRepository.CLAIM_LEASE_MS) };
    this.waits.set(key, claimed);
    return claimed;
  }

  async release(jobId: string, taskIndex: number, wakeAt: Date, claimedUntil: Date): Promise<AgentTaskWait | null> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    if (wait?.state !== 'claimed' || wait.claimedUntil?.getTime() !== claimedUntil.getTime()) return null;
    const released = { ...wait, state: 'scheduled' as const, wakeAt, claimedUntil: null };
    this.waits.set(key, released);
    return released;
  }

  async completeClaim(jobId: string, taskIndex: number, claimedUntil: Date): Promise<boolean> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    if (wait?.state !== 'claimed' || wait.claimedUntil?.getTime() !== claimedUntil.getTime()) return false;
    this.waits.set(key, { ...wait, claimedUntil: null });
    return true;
  }

  async cancel(jobId: string, taskIndex: number): Promise<boolean> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    if (wait?.state !== 'scheduled') return false;
    this.waits.set(key, { ...wait, state: 'cancelled' });
    return true;
  }
}

const wait = (jobId: string, wakeAt = new Date(1), overrides: Partial<AgentTaskWait> = {}): AgentTaskWait => ({
  jobId, taskIndex: 0, wakeAt, reason: 'external work', state: 'scheduled', ...overrides,
});

describe('AgentWakeScheduler', () => {
  it('rehydrates a due wait at startup and wakes it exactly once', async() => {
    // risk: app restart strands a parked worker or resumes its thread twice
    vi.useFakeTimers();
    const now = () => 2;
    const row = wait('job-1');
    const repository = new MemoryWaitRepository(row, now);
    const wake = vi.fn(async() => undefined);
    const scheduler = new AgentWakeScheduler(repository as any, wake, now);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RESWEEP_INTERVAL_MS * 2);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repository.row('job-1', 0)?.claimedUntil).toBeNull();
    scheduler.stop();
    vi.useRealTimers();
  });

  it('does not wake a 30-day wait before its deadline and wakes it at the deadline', async() => {
    // risk: a long wait wakes immediately when Node clamps an oversized timeout to 1ms
    vi.useFakeTimers();
    try {
      const startAt = new Date('2026-12-08T00:00:00.000Z');
      const delayMs = 30 * 24 * 60 * 60 * 1_000;
      vi.setSystemTime(startAt);
      const longWait = wait('job-long-wait', new Date(startAt.getTime() + delayMs));
      const wake = vi.fn(async() => undefined);
      const scheduler = new AgentWakeScheduler(new MemoryWaitRepository(longWait) as any, wake);

      scheduler.schedule(longWait);
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(wake).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a long wait after its first timer chunk is re-armed', async() => {
    // risk: cancelling after the first max-delay chunk leaves a later timer that wakes the worker
    vi.useFakeTimers();
    try {
      const startAt = new Date('2026-12-08T00:00:00.000Z');
      const delayMs = 30 * 24 * 60 * 60 * 1_000;
      vi.setSystemTime(startAt);
      const longWait = wait('job-long-cancel', new Date(startAt.getTime() + delayMs));
      const wake = vi.fn(async() => undefined);
      const scheduler = new AgentWakeScheduler(new MemoryWaitRepository(longWait) as any, wake);

      scheduler.schedule(longWait);
      await vi.advanceTimersByTimeAsync(2 ** 31 - 1);
      scheduler.cancel(longWait.jobId, longWait.taskIndex);
      await vi.advanceTimersByTimeAsync(delayMs);
      expect(wake).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does nothing when a manager message cancels the durable wait before the old timer fires', async() => {
    // risk: a manager message wakes now, then the old timer wakes the same thread again
    vi.useFakeTimers();
    const now = () => 2;
    const row = wait('job-1', new Date(1_000));
    const repository = new MemoryWaitRepository(row, now);
    const wake = vi.fn(async() => undefined);
    const scheduler = new AgentWakeScheduler(repository as any, wake, now);
    scheduler.schedule(row);
    expect(await repository.cancel('job-1', 0)).toBe(true);
    scheduler.cancel('job-1', 0);
    await vi.runAllTimersAsync();
    expect(await repository.claim('job-1', 0)).toBeNull();
    expect(wake).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('releases and retries a claimed wake whose delivery throws instead of stranding it claimed', async() => {
    // risk: wakeParkedAgent threw after claim; an exception must not strand the parked worker
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 2;
    const clock = () => now;
    const repository = new MemoryWaitRepository(wait('job-1'), clock);
    const wake = vi.fn(() => Promise.resolve()).mockRejectedValueOnce(new Error('Thread t is not a parked agent job.'));
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(repository.row('job-1', 0)?.state).toBe('scheduled');
    now += AgentWakeScheduler.RETRY_DELAY_MS;
    await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RETRY_DELAY_MS);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(repository.row('job-1', 0)?.claimedUntil).toBeNull();
    scheduler.stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retries a wake that was deferred because the thread had a turn in flight', async() => {
    // risk: wakeParkedAgent returned false (turn already running) and the timer wake was simply lost
    vi.useFakeTimers();
    let now = 2;
    const clock = () => now;
    const repository = new MemoryWaitRepository(wait('job-1'), clock);
    const wake = vi.fn(() => Promise.resolve(true)).mockResolvedValueOnce(false);
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    now += AgentWakeScheduler.RETRY_DELAY_MS;
    await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RETRY_DELAY_MS);
    expect(wake).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RESWEEP_INTERVAL_MS * 2);
    expect(wake).toHaveBeenCalledTimes(2);
    scheduler.stop();
    vi.useRealTimers();
  });

  it('reclaims a hung wake when its claim lease expires and keeps one retry timer per claim', async() => {
    // risk: a wake promise that never settles leaves its row claimed forever without recovery
    vi.useFakeTimers();
    let now = 2;
    const clock = () => now;
    const repository = new MemoryWaitRepository(wait('hung-wake'), clock);
    const wake = vi.fn(() => new Promise<boolean>(() => {}));
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(1);
    const firstLease = repository.row('hung-wake', 0)?.claimedUntil;
    expect(firstLease).toBeInstanceOf(Date);

    now = firstLease!.getTime();
    await vi.advanceTimersByTimeAsync(AgentTaskWaitRepository.CLAIM_LEASE_MS);
    expect(wake).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(wake).toHaveBeenCalledTimes(2);
    scheduler.stop();
    vi.useRealTimers();
  });

  it('keeps re-arming after the sixth failed delivery with no retry cap', async() => {
    // risk: the sixth undelivered wake is left until app restart and strands the parked manager
    vi.useFakeTimers();
    let now = 2;
    const clock = () => now;
    const repository = new MemoryWaitRepository(wait('job-1'), clock);
    const wake = vi.fn(async() => false);
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(0);

    for (let attempt = 2; attempt <= 7; attempt++) {
      const delay = AgentWakeScheduler.RETRY_DELAY_MS * (attempt - 1);
      now += delay;
      await vi.advanceTimersByTimeAsync(delay);
    }

    expect(wake).toHaveBeenCalledTimes(7);
    expect(repository.row('job-1', 0)?.state).toBe('scheduled');
    scheduler.stop();
    vi.useRealTimers();
  });

  it('retries cleanly when claim() throws a transient error before taking ownership', async() => {
    // risk: a transient DB error inside claim() drops the wake timer and strands the parked wait
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let now = 2;
    const clock = () => now;
    const repository = new MemoryWaitRepository(wait('job-claim-err'), clock);
    const originalClaim = repository.claim.bind(repository);
    let claimCalls = 0;
    repository.claim = async(jobId: string, taskIndex: number) => {
      claimCalls++;
      if (claimCalls === 1) throw new Error('connection reset');
      return originalClaim(jobId, taskIndex);
    };
    const wake = vi.fn(async() => true);
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(claimCalls).toBe(1);
      expect(wake).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();

      now += AgentWakeScheduler.RETRY_DELAY_MS;
      await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RETRY_DELAY_MS);
      expect(claimCalls).toBe(2);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(repository.row('job-claim-err', 0)?.claimedUntil).toBeNull();
    } finally {
      scheduler.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('recovers a wait stranded across restart with an active claim lease via periodic resweep', async() => {
    // risk: a wait claimed right before restart is absent from scheduled() at boot and stays stranded after lease expiry
    vi.useFakeTimers();
    let now = 1_000;
    const clock = () => now;
    const leasedUntil = new Date(now + 15_000);
    const repository = new MemoryWaitRepository(
      wait('job-stranded', new Date(1), { state: 'claimed', claimedUntil: leasedUntil }),
      clock,
    );
    const wake = vi.fn(async() => true);
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(wake).not.toHaveBeenCalled();

      now = leasedUntil.getTime() + 1;
      await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RESWEEP_INTERVAL_MS);
      await vi.advanceTimersByTimeAsync(1);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(repository.row('job-stranded', 0)?.claimedUntil).toBeNull();
    } finally {
      scheduler.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('does not disrupt or duplicate an in-flight delivery when periodic resweep runs', async() => {
    // risk: calling schedule() on an active delivery would bump deliveryGenerations and orphan or duplicate the wake
    vi.useFakeTimers();
    let now = 2;
    const clock = () => now;
    const row = wait('job-inflight', new Date(1));
    const repository = new MemoryWaitRepository(row, clock);
    const originalScheduled = repository.scheduled.bind(repository);
    let sweepSawRow = false;
    let firstStart = true;
    repository.scheduled = async() => {
      if (firstStart) {
        firstStart = false;
        return originalScheduled();
      }
      sweepSawRow = true;
      return [row];
    };

    let resolveWake!: (value: boolean) => void;
    const wake = vi.fn(() => new Promise<boolean>(resolve => {
      resolveWake = resolve;
    }));
    const completeSpy = vi.spyOn(repository, 'completeClaim');
    const scheduler = new AgentWakeScheduler(repository as any, wake, clock);
    try {
      await scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(wake).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(AgentWakeScheduler.RESWEEP_INTERVAL_MS);
      expect(sweepSawRow).toBe(true);
      expect(wake).toHaveBeenCalledTimes(1);

      resolveWake(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(wake).toHaveBeenCalledTimes(1);
      expect(completeSpy).toHaveBeenCalledTimes(1);
      expect(repository.row('job-inflight', 0)?.claimedUntil).toBeNull();
    } finally {
      scheduler.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
