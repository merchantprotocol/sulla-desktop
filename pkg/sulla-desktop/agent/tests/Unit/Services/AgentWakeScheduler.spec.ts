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

  async claim(jobId: string, taskIndex: number, waitId?: string): Promise<AgentTaskWait | null> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    const leaseExpired = wait?.state === 'claimed' && wait.claimedUntil != null && wait.claimedUntil.getTime() <= this.now();
    if (!wait || (waitId !== undefined && wait.waitId !== waitId) || wait.wakeAt.getTime() > this.now() ||
      (wait.state !== 'scheduled' && !leaseExpired)) return null;
    const claimed = { ...wait, state: 'claimed' as const, claimedUntil: new Date(this.now() + AgentTaskWaitRepository.CLAIM_LEASE_MS) };
    this.waits.set(key, claimed);
    return claimed;
  }

  async release(jobId: string, taskIndex: number, wakeAt: Date, claimedUntil: Date, waitId?: string): Promise<AgentTaskWait | null> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    if (wait?.state !== 'claimed' || (waitId !== undefined && wait.waitId !== waitId) || wait.claimedUntil?.getTime() !== claimedUntil.getTime()) return null;
    const released = { ...wait, state: 'scheduled' as const, wakeAt, claimedUntil: null };
    this.waits.set(key, released);
    return released;
  }

  async completeClaim(jobId: string, taskIndex: number, claimedUntil: Date, waitId?: string): Promise<boolean> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    if (wait?.state !== 'claimed' || (waitId !== undefined && wait.waitId !== waitId) || wait.claimedUntil?.getTime() !== claimedUntil.getTime()) return false;
    this.waits.set(key, { ...wait, state: 'consumed', claimedUntil: null });
    return true;
  }

  async isConsumed(waitId: string): Promise<boolean> {
    return Array.from(this.waits.values()).some(wait => wait.waitId === waitId && wait.state === 'consumed');
  }

  async ownsClaim(jobId: string, taskIndex: number, claimedUntil: Date, waitId?: string): Promise<boolean> {
    const wait = this.row(jobId, taskIndex);
    return wait?.state === 'claimed' && (waitId === undefined || wait.waitId === waitId) && wait.claimedUntil?.getTime() === claimedUntil.getTime();
  }

  async cancel(jobId: string, taskIndex: number, waitId?: string): Promise<boolean> {
    const key = this.key(jobId, taskIndex);
    const wait = this.waits.get(key);
    if (!wait || (waitId !== undefined && wait.waitId !== waitId) || !['scheduled', 'claimed'].includes(wait.state)) return false;
    this.waits.set(key, { ...wait, state: 'cancelled' });
    return true;
  }
}

const wait = (jobId: string, wakeAt = new Date(1), overrides: Partial<AgentTaskWait> = {}): AgentTaskWait => ({
  waitId: `${ jobId }-wait`, jobId, taskIndex: 0, wakeAt, reason: 'external work', state: 'scheduled', ...overrides,
});

describe('AgentWakeScheduler', () => {
  // Story: A parked agent is not woken before its requested timer so that work does not spin early
  // Asked: 2026-12-10 · Source: ACCEPTANCE-silent-turn-loops.md S7
  // Catches: an early stale timer claiming and delivering a wait whose wake time is still in the future
  it('refuses an early stale timer claim before the persisted wake time', async() => {
    vi.useFakeTimers();
    try {
      const now = 1_000;
      const current = wait('job-early', new Date(2_000));
      const repository = new MemoryWaitRepository(current, () => now);
      const wake = vi.fn(async() => undefined);
      const scheduler = new AgentWakeScheduler(repository as any, wake, () => now);

      scheduler.schedule({ ...current, wakeAt: new Date(1_000) });
      await vi.advanceTimersByTimeAsync(0);

      expect(wake).not.toHaveBeenCalled();
      expect(repository.row('job-early', 0)).toMatchObject({ state: 'scheduled', wakeAt: new Date(2_000) });
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Story: A parked agent is woken only once for one wait so that lease retries cannot spin duplicate turns
  // Asked: 2026-12-10 · Source: ACCEPTANCE-silent-turn-loops.md S7
  // Catches: lease expiry re-firing the same persisted wait while its first delivery is still in flight
  it('delivers one wake exactly once when its claim lease re-fires', async() => {
    vi.useFakeTimers();
    try {
      let now = 2;
      let finishWake!: () => void;
      const repository = new MemoryWaitRepository(wait('job-once'), () => now);
      const wake = vi.fn(() => new Promise<void>(resolve => { finishWake = resolve }));
      const scheduler = new AgentWakeScheduler(repository as any, wake, () => now);

      await scheduler.start();
      await vi.advanceTimersByTimeAsync(0);
      now += AgentTaskWaitRepository.CLAIM_LEASE_MS;
      await vi.advanceTimersByTimeAsync(AgentTaskWaitRepository.CLAIM_LEASE_MS);
      expect(wake).toHaveBeenCalledTimes(1);

      finishWake();
      await vi.advanceTimersByTimeAsync(0);
      expect(repository.row('job-once', 0)?.state).toBe('consumed');
      expect(wake).toHaveBeenCalledTimes(1);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  // Story: Re-scheduling a parked agent replaces its old timer so that only the newest wait can wake it
  // Asked: 2026-12-10 · Source: ACCEPTANCE-silent-turn-loops.md S7
  // Catches: an old timer claiming or consuming a replacement wait for the same job task
  it('does not let an old timer consume a replacement wait', async() => {
    vi.useFakeTimers();
    try {
      const now = 1_000;
      const replacement = wait('job-replaced', new Date(2_000), { waitId: 'new-wait' });
      const repository = new MemoryWaitRepository(replacement, () => now);
      const wake = vi.fn(async() => undefined);
      const scheduler = new AgentWakeScheduler(repository as any, wake, () => now);

      scheduler.schedule(wait('job-replaced', new Date(1_000), { waitId: 'old-wait' }));
      await vi.advanceTimersByTimeAsync(0);

      expect(wake).not.toHaveBeenCalled();
      expect(repository.row('job-replaced', 0)).toEqual(replacement);
      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rehydrates a due wait at startup and wakes it exactly once', async() => {
    // risk: app restart strands a parked worker or resumes its thread twice
    vi.useFakeTimers();
    const now = () => 2;
    const row = wait('job-1');
    const repository = new MemoryWaitRepository(row, now);
    const wake = vi.fn(async() => undefined);
    const scheduler = new AgentWakeScheduler(repository as any, wake, now);
    await scheduler.start();
    await vi.runAllTimersAsync();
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
    await vi.runAllTimersAsync();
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
});
