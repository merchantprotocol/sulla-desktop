// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../Support/TestHomeEnv';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AgentTaskWaitRepository, type AgentTaskWait } from '../../app/Repositories/AgentTaskWaitRepository';
import { AgentWakeScheduler } from '../../services/AgentWakeScheduler';
import { TestDatabase } from '../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('Agent task wait claim leases with real Postgres', () => {
  const database = new TestDatabase();
  let repository: AgentTaskWaitRepository;

  beforeAll(async() => {
    await database.initialize();
    repository = new AgentTaskWaitRepository({
      query: (sql: string, bindings: unknown[] = []) => database.query<any>(sql, bindings),
    } as any);
  }, 60_000);

  afterAll(async() => database.dispose());

  const createJob = async(jobId: string): Promise<void> => {
    await database.query(`INSERT INTO agent_jobs (job_id, status) VALUES ($1, 'running')`, [jobId]);
  };

  it('reclaims an expired claim through one concurrent CAS winner and fences stale owners', async() => {
    // risk: a hung or crashed wake strands a manager forever, or two schedulers deliver the same wait
    const jobId = 'task-wait-lease-cas';
    await createJob(jobId);
    await repository.schedule({ jobId, taskIndex: 0, wakeAt: new Date(Date.now() - 60_000), reason: 'hung wake', state: 'scheduled' });
    const first = await repository.claim(jobId, 0);
    expect(first?.claimedUntil).toBeInstanceOf(Date);

    await database.query(`UPDATE agent_task_waits SET claimed_until=now() - interval '1 second' WHERE job_id=$1 AND task_index=0`, [jobId]);
    expect((await repository.scheduled()).map(wait => wait.jobId)).toContain(jobId);
    const claims = await Promise.all([repository.claim(jobId, 0), repository.claim(jobId, 0)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const winner = claims.find(Boolean)!;
    expect(winner).toMatchObject({ state: 'claimed', reason: 'hung wake', claimedUntil: expect.any(Date) });

    expect(await repository.release(jobId, 0, new Date(Date.now() + 10_000), first!.claimedUntil!)).toBeNull();
    expect(await repository.completeClaim(jobId, 0, winner.claimedUntil!)).toBe(true);
    expect(await repository.claim(jobId, 0)).toBeNull();
    expect((await repository.scheduled()).map(wait => wait.jobId)).not.toContain(jobId);
  });

  it('releases only the current lease and clears its expiry before rescheduling', async() => {
    // risk: a stale failed wake releases a newer scheduler claim or leaves a delivered row eligible for replay
    const jobId = 'task-wait-lease-release';
    await createJob(jobId);
    await repository.schedule({ jobId, taskIndex: 0, wakeAt: new Date(Date.now() - 60_000), reason: 'retry', state: 'scheduled' });
    const claim = await repository.claim(jobId, 0);
    const retryAt = new Date(Date.now() + 30_000);

    const released = await repository.release(jobId, 0, retryAt, claim!.claimedUntil!);
    expect(released).toMatchObject({ state: 'scheduled', wakeAt: retryAt, claimedUntil: null });
    expect(await repository.release(jobId, 0, retryAt, claim!.claimedUntil!)).toBeNull();
    expect((await repository.scheduled()).map(wait => wait.jobId)).toContain(jobId);
    // This suite shares a database; leave no scheduled retry for the startup case.
    expect(await repository.cancel(jobId, 0)).toBe(true);
  });

  it('startup wakes overdue scheduled and expired-claimed rows exactly once', async() => {
    // risk: app restart skips a claimed row left by a hung wake, or duplicate claims double-fire
    const scheduledJob = 'task-wait-startup-scheduled';
    const expiredJob = 'task-wait-startup-expired';
    await createJob(scheduledJob);
    await createJob(expiredJob);
    const overdue = new Date(Date.now() - 60_000);
    await repository.schedule({ jobId: scheduledJob, taskIndex: 0, wakeAt: overdue, reason: 'scheduled', state: 'scheduled' });
    await repository.schedule({ jobId: expiredJob, taskIndex: 0, wakeAt: overdue, reason: 'expired', state: 'scheduled' });
    await repository.claim(expiredJob, 0);
    await database.query(`UPDATE agent_task_waits SET claimed_until=now() - interval '1 second' WHERE job_id=$1 AND task_index=0`, [expiredJob]);

    const wake = vi.fn(async(_wait: AgentTaskWait) => true);
    // The full suite shares a migrated schema. Use the real query, but hand the
    // scheduler only this test's rows; claims and completions still use real SQL.
    const scheduled = repository.scheduled.bind(repository);
    const fixtureJobs = new Set([scheduledJob, expiredJob]);
    const scheduledSpy = vi.spyOn(repository, 'scheduled').mockImplementation(async() =>
      (await scheduled()).filter(wait => fixtureJobs.has(wait.jobId)));
    const scheduler = new AgentWakeScheduler(repository, wake);
    const completedJobs: string[] = [];
    const completeClaim = repository.completeClaim.bind(repository);
    const completionSpy = vi.spyOn(repository, 'completeClaim').mockImplementation(async(jobId, taskIndex, claimedUntil, waitId) => {
      const result = await completeClaim(jobId, taskIndex, claimedUntil, waitId);
      if (result) completedJobs.push(jobId);
      return result;
    });
    try {
      await scheduler.start();
      await vi.waitFor(() => expect([...completedJobs].sort()).toEqual([expiredJob, scheduledJob].sort()), { timeout: 2_000, interval: 20 });

      expect(wake.mock.calls.map(([wait]) => wait.jobId).sort()).toEqual([expiredJob, scheduledJob].sort());
      expect(wake).toHaveBeenCalledTimes(2);
      expect(await repository.claim(scheduledJob, 0)).toBeNull();
      expect(await repository.claim(expiredJob, 0)).toBeNull();
    } finally {
      scheduler.stop();
      completionSpy.mockRestore();
      scheduledSpy.mockRestore();
    }
  });
});
