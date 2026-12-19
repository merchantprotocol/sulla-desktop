// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../Support/TestHomeEnv';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// CI installs dependencies without the Electron binary; the repository and wake paths never need a real Electron.
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false, on: () => undefined },
  safeStorage: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, removeHandler: () => undefined, on: () => undefined },
}));
import { AgentTaskWaitRepository, type AgentTaskWait } from '../../app/Repositories/AgentTaskWaitRepository';
import { AgentWakeScheduler } from '../../services/AgentWakeScheduler';
import { TestDatabase } from '../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('AgentTaskWaitRepository with real Postgres', () => {
  const database = new TestDatabase();
  let registry: typeof import('../../tools/agents/jobRegistry');
  let provider: typeof import('../../services/AgentWaitServices').agentWaitProvider;
  let repository: typeof provider.repository;

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    const { postgresClient } = await import('../../database/PostgresClient');
    await postgresClient.initialize();
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    await database.applyMigrations();
    registry = await import('../../tools/agents/jobRegistry');
    provider = (await import('../../services/AgentWaitServices')).agentWaitProvider;
    repository = provider.repository;
  }, 60_000);

  afterAll(async() => database.dispose());

  const schedule = async(wait: AgentTaskWait): Promise<boolean> => {
    try {
      await provider.parking.park(wait.jobId, wait.taskIndex, { wakeAt: wait.wakeAt, reason: wait.reason } as any); return true;
    } catch (error) {
      if ((error as Error).message.includes('no longer running')) return false;
      throw new Error(`schedule threw: ${ (error as Error).message }`, { cause: error });
    }
  };

  it('atomically schedules and parks a running task, then enforces claim/cancel CAS', async() => {
    // risk: lifecycle policy — a successful wait must survive process loss and wake at most once.
    const job = await registry.createJob([
      { agentId: 'worker', label: 'waiter', prompt: 'wait', status: 'running', threadId: 'waiter-thread' },
    ]);
    const wakeAt = new Date(Date.now() + 60_000);
    expect(await schedule({ jobId: job.jobId, taskIndex: 0, wakeAt, reason: 'durable wait', state: 'scheduled' })).toBe(true);

    const rows = await database.query<any>('SELECT * FROM agent_task_waits WHERE job_id=$1 AND task_index=0', [job.jobId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe('scheduled');
    expect(rows[0].reason).toBe('durable wait');
    const persisted = await database.query<any>('SELECT status, tasks FROM agent_jobs WHERE job_id=$1', [job.jobId]);
    expect(persisted[0].status).toBe('parked');
    expect(persisted[0].tasks[0]).toMatchObject({ status: 'parked', waitReason: 'durable wait', wakeAt: wakeAt.getTime() });

    // A wait is never claimed before its timer is due.
    expect(await repository.claim(job.jobId, 0)).toBeNull();
    await database.query(`UPDATE agent_task_waits SET wake_at=now() - interval '1 second' WHERE job_id=$1 AND task_index=0`, [job.jobId]);
    const claim = await repository.claim(job.jobId, 0);
    expect(claim).toMatchObject({ state: 'claimed', reason: 'durable wait', claimedUntil: expect.any(Date) });
    expect(await repository.claim(job.jobId, 0)).toBeNull();
    expect(await repository.completeClaim(job.jobId, 0, claim!.claimedUntil!)).toBe(true);
    expect(await repository.claim(job.jobId, 0)).toBeNull();
    // A delivered (consumed) wait can no longer be cancelled or claimed again.
    expect(await repository.cancel(job.jobId, 0)).toBe(false);
  });

  it('releases an undelivered claimed wake back to the schedule, but never revives a cancelled one', async() => {
    // risk: a claimed wake that failed to deliver stayed claimed forever; restarts only reload 'scheduled' rows
    const job = await registry.createJob([
      { agentId: 'worker', label: 'waiter', prompt: 'wait', status: 'running', threadId: 'release-thread' },
    ]);
    expect(await schedule({ jobId: job.jobId, taskIndex: 0, wakeAt: new Date(Date.now() - 1_000), reason: 'deploy', state: 'scheduled' })).toBe(true);
    const claim = await repository.claim(job.jobId, 0);
    expect(claim).toMatchObject({ state: 'claimed', claimedUntil: expect.any(Date) });

    const retryAt = new Date(Date.now() + 30_000);
    expect(await repository.release(job.jobId, 0, retryAt, claim!.claimedUntil!)).toMatchObject({ state: 'scheduled', reason: 'deploy', wakeAt: retryAt, claimedUntil: null });
    expect((await repository.scheduled()).map(wait => wait.jobId)).toContain(job.jobId);

    expect(await repository.cancel(job.jobId, 0)).toBe(true);
    expect(await repository.release(job.jobId, 0, retryAt, claim!.claimedUntil!)).toBeNull();
    expect(await repository.pending(job.jobId, 0)).toBeNull();
  });

  it('restores expired claims and lets only one concurrent claim own the next lease', async() => {
    // risk: app restart or a hung wake strands a claimed row; concurrent schedulers must not double-fire it
    const job = await registry.createJob([
      { agentId: 'worker', label: 'waiter', prompt: 'wait', status: 'running', threadId: 'lease-thread' },
    ]);
    expect(await schedule({ jobId: job.jobId, taskIndex: 0, wakeAt: new Date(Date.now() - 60_000), reason: 'expired lease', state: 'scheduled' })).toBe(true);
    const originalClaim = await repository.claim(job.jobId, 0);
    expect(originalClaim?.claimedUntil).toBeInstanceOf(Date);
    await database.query(`UPDATE agent_task_waits SET claimed_until=now() - interval '1 second' WHERE job_id=$1 AND task_index=0`, [job.jobId]);

    expect((await repository.scheduled()).map(wait => wait.jobId)).toContain(job.jobId);
    const concurrentRepository = new AgentTaskWaitRepository({
      query: (sql: string, bindings: unknown[] = []) => database.query<any>(sql, bindings),
    } as any);
    const claims = await Promise.all([concurrentRepository.claim(job.jobId, 0), concurrentRepository.claim(job.jobId, 0)]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const winner = claims.find(Boolean)!;
    expect(winner).toMatchObject({ state: 'claimed', reason: 'expired lease', claimedUntil: expect.any(Date) });
    expect(await repository.completeClaim(job.jobId, 0, winner.claimedUntil!)).toBe(true);
    expect(await repository.claim(job.jobId, 0)).toBeNull();
    expect((await repository.scheduled()).map(wait => wait.jobId)).not.toContain(job.jobId);
  });

  it('startup fires overdue scheduled and expired-claimed rows exactly once', async() => {
    // risk: restart skips claimed rows left by a hung wake, or concurrent startup restores double-fire one row
    const scheduledJob = await registry.createJob([
      { agentId: 'worker', label: 'scheduled', prompt: 'wait', status: 'running', threadId: 'startup-scheduled-thread' },
    ]);
    const claimedJob = await registry.createJob([
      { agentId: 'worker', label: 'claimed', prompt: 'wait', status: 'running', threadId: 'startup-claimed-thread' },
    ]);
    const overdue = new Date(Date.now() - 60_000);
    expect(await schedule({ jobId: scheduledJob.jobId, taskIndex: 0, wakeAt: overdue, reason: 'restart scheduled', state: 'scheduled' })).toBe(true);
    expect(await schedule({ jobId: claimedJob.jobId, taskIndex: 0, wakeAt: overdue, reason: 'restart claimed', state: 'scheduled' })).toBe(true);
    expect(await repository.claim(claimedJob.jobId, 0)).toMatchObject({ state: 'claimed', claimedUntil: expect.any(Date) });
    await database.query(`UPDATE agent_task_waits SET claimed_until=now() - interval '1 second' WHERE job_id=$1 AND task_index=0`, [claimedJob.jobId]);

    // Real timers: both rows are overdue so they fire at once. Fake timers would also fire the
    // single-connection pool's connect timeout while the two wakes queue for the one connection.
    const wake = vi.fn(async(_wait: AgentTaskWait) => true);
    const scheduler = new AgentWakeScheduler(repository, wake);
    try {
      await scheduler.start();
      await vi.waitFor(async() => {
        const states = await database.query<any>(`SELECT state FROM agent_task_waits WHERE job_id = ANY($1::text[])`, [[claimedJob.jobId, scheduledJob.jobId]]);
        expect(states.map(row => row.state)).toEqual(['consumed', 'consumed']);
      }, { timeout: 15_000, interval: 50 });

      expect(wake.mock.calls.map(([row]) => row.jobId).sort()).toEqual([claimedJob.jobId, scheduledJob.jobId].sort());
      expect(wake).toHaveBeenCalledTimes(2);
      expect(await repository.claim(claimedJob.jobId, 0)).toBeNull();
      expect(await repository.claim(scheduledJob.jobId, 0)).toBeNull();
    } finally {
      scheduler.stop();
    }
  });

  it('keeps the job running while a sibling task remains running', async() => {
    // risk: lifecycle policy — parking one sibling must not hide another live worker from recovery.
    const job = await registry.createJob([
      { agentId: 'worker', label: 'waiter', prompt: 'wait', status: 'running', threadId: 'first-thread' },
      { agentId: 'worker', label: 'runner', prompt: 'run', status: 'running', threadId: 'second-thread' },
    ]);
    expect(await schedule({ jobId: job.jobId, taskIndex: 0, wakeAt: new Date(Date.now() + 60_000), reason: 'sibling wait', state: 'scheduled' })).toBe(true);
    const rows = await database.query<any>('SELECT status, tasks FROM agent_jobs WHERE job_id=$1', [job.jobId]);
    expect(rows[0].status).toBe('running');
    expect(rows[0].tasks.map((task: any) => task.status)).toEqual(['parked', 'running']);
    expect(await repository.cancel(job.jobId, 0)).toBe(true);
    expect(await repository.cancel(job.jobId, 0)).toBe(false);
  });

  it('refuses to schedule a wait for a task that is not running', async() => {
    // risk: lifecycle policy — terminal or already parked work must not be resurrected by a new timer.
    const job = await registry.createJob([
      { agentId: 'worker', label: 'done', prompt: 'done', status: 'completed', threadId: 'done-thread' },
    ]);
    expect(await schedule({ jobId: job.jobId, taskIndex: 0, wakeAt: new Date(Date.now() + 60_000), reason: 'invalid wait', state: 'scheduled' })).toBe(false);
    expect(await repository.pending(job.jobId, 0)).toBeNull();
  });

  // Story: Scheduled waits and released retries anchor wake_at to PostgreSQL now() via delayMs and expose DB clock metadata through current() vs pending()
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: Postgres SQL computing host-skewed wake_at, missing dbNow/remainingMs/claimedRemainingMs, or current() missing claimed rows
  it('anchors schedule/release via delayMs in PostgreSQL and differentiates current() from pending()', async() => {
    const job = await registry.createJob([
      { agentId: 'worker', label: 'skew-safe', prompt: 'wait', status: 'running', threadId: 'skew-safe-thread' },
    ]);
    // Pass a deliberately skewed host wakeAt (+1 hour), while delayMs is 30 seconds in DB time.
    const skewedHostWakeAt = new Date(Date.now() + 3_600_000);
    const scheduled = await repository.schedule(
      { jobId: job.jobId, taskIndex: 0, wakeAt: skewedHostWakeAt, reason: 'db-anchored', state: 'scheduled' },
      { delayMs: 30_000 },
    );

    expect(scheduled.dbNow).toBeInstanceOf(Date);
    expect(scheduled.remainingMs).toBeGreaterThanOrEqual(25_000);
    expect(scheduled.remainingMs).toBeLessThanOrEqual(31_000);
    expect(scheduled.wakeAt.getTime() - scheduled.dbNow!.getTime()).toBeGreaterThanOrEqual(25_000);
    expect(scheduled.wakeAt.getTime() - scheduled.dbNow!.getTime()).toBeLessThanOrEqual(31_000);
    expect(scheduled.claimedRemainingMs).toBeUndefined();

    // Advance DB deadline to due, claim, and verify current() sees claimed + claimedRemainingMs while pending() returns null.
    await database.query(`UPDATE agent_task_waits SET wake_at=now() - interval '1 second' WHERE job_id=$1 AND task_index=0`, [job.jobId]);
    const claimed = await repository.claim(job.jobId, 0, scheduled.waitId);
    expect(claimed).not.toBeNull();
    expect(claimed!.state).toBe('claimed');
    expect(claimed!.dbNow).toBeInstanceOf(Date);
    expect(claimed!.claimedRemainingMs).toBeGreaterThan(0);

    const active = await repository.current(job.jobId, 0);
    expect(active).toMatchObject({ waitId: scheduled.waitId, state: 'claimed' });
    expect(active?.claimedRemainingMs).toBeGreaterThan(0);
    expect(await repository.pending(job.jobId, 0)).toBeNull();

    // release() with delayMs anchors retry wake_at to PostgreSQL now() rather than a skewed host retryAt.
    const released = await repository.release(job.jobId, 0, skewedHostWakeAt, claimed!.claimedUntil!, scheduled.waitId, 15_000);
    expect(released).not.toBeNull();
    expect(released!.state).toBe('scheduled');
    expect(released!.remainingMs).toBeGreaterThanOrEqual(10_000);
    expect(released!.remainingMs).toBeLessThanOrEqual(16_000);
    expect(await repository.cancel(job.jobId, 0, scheduled.waitId)).toBe(true);
  });
});
