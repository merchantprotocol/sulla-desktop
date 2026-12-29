// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { JobIdGenerator } from '../../../app/Services/JobIdGenerator';
import { JobRuntimeRegistry } from '../../../app/Services/JobRuntimeRegistry';
import { SpawnDedupeGuard } from '../../../app/Services/SpawnDedupeGuard';
import { SpawnJobCreator, type SpawnJobRepository } from '../../../app/Services/SpawnJobCreator';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';

// Story: Relaunching a worker with the same label right after it failed or was stopped starts a fresh job instead of handing back the dead one
// Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 6, PR #4705)
// Catches: the label dedupe reusing a failed/stopped job (or one whose task errored) so the retry never runs

const NOW = 1_800_000_000_000;
const clock = { now: () => new Date(NOW) } as any;

describe('SpawnDedupeGuard.isEligible', () => {
  const guard = new SpawnDedupeGuard(clock);
  const recent = NOW - 5_000;

  it('absorbs a retry only for a live job or a completed job with a usable task', () => {
    expect(guard.isEligible({ createdAt: recent, status: 'running', tasks: [{ status: 'running' }] })).toBe(true);
    expect(guard.isEligible({ createdAt: recent, status: 'parked', tasks: [{ status: 'parked' }] })).toBe(true);
    expect(guard.isEligible({ createdAt: recent, status: 'completed', tasks: [{ status: 'completed' }] })).toBe(true);
  });

  it('never absorbs a retry for a failed or stopped job', () => {
    expect(guard.isEligible({ createdAt: recent, status: 'failed', tasks: [{ status: 'error' }] })).toBe(false);
    expect(guard.isEligible({ createdAt: recent, status: 'stopped', tasks: [{ status: 'stopped' }] })).toBe(false);
  });

  it('never absorbs a retry when the task itself ended in error, stopped, lost or blocked, even under a running/completed job', () => {
    for (const taskStatus of ['error', 'stopped', 'lost', 'blocked']) {
      expect(guard.isEligible({ createdAt: recent, status: 'running', tasks: [{ status: taskStatus }] }), taskStatus).toBe(false);
      expect(guard.isEligible({ createdAt: recent, status: 'completed', tasks: [{ status: taskStatus }] }), taskStatus).toBe(false);
    }
  });
});

describe('AgentJobRepository.recentSpawnJob', () => {
  let db: PGlite;
  let repo: AgentJobRepository;
  beforeAll(async() => {
    db = new PGlite();
    await db.exec(`CREATE TABLE agent_jobs (
      job_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ,
      task_count INTEGER DEFAULT 1, results JSONB DEFAULT '[]'::jsonb, tasks JSONB NOT NULL DEFAULT '[]'::jsonb, error TEXT,
      parent_channel TEXT, parent_thread_id TEXT, parent_agent_id TEXT, visibility TEXT, parent_job_id TEXT, parent_task_index INTEGER,
      parent_job_detached BOOLEAN DEFAULT FALSE, project_task_ids JSONB DEFAULT '[]'::jsonb, completion_delivered_at TIMESTAMPTZ,
      waiting_on_children INTEGER DEFAULT 0, restart_resume_count INTEGER DEFAULT 0, dismissed_at TIMESTAMPTZ,
      stopped_by JSONB, stop_reason TEXT, orphaned_child_notices JSONB DEFAULT '[]'::jsonb
    )`);
    const connection = { select: async(sql: string, params?: unknown[]) => (await db.query(sql, params as any[])).rows } as any;
    repo = new AgentJobRepository(connection);
  });
  afterAll(async() => { await db.close() });
  beforeEach(async() => { await db.exec('DELETE FROM agent_jobs') });

  const insert = (jobId: string, status: string, label = 'build-it') => db.query(
    `INSERT INTO agent_jobs (job_id, status, parent_thread_id, tasks, created_at) VALUES ($1, $2, 'parent-a', $3::jsonb, to_timestamp($4 / 1000.0))`,
    [jobId, status, JSON.stringify([{ label, agentId: 'worker', status: status === 'failed' ? 'error' : status }]), NOW - 1_000]);
  const find = (label = 'build-it') => repo.recentSpawnJob('parent-a', undefined, label, NOW - 30_000);

  it('never returns a failed or stopped job for the label', async() => {
    await insert('j-failed', 'failed');
    await insert('j-stopped', 'stopped');
    expect(await find()).toBeUndefined();
  });

  it('returns a running, parked or completed job for the same label, and not for another label', async() => {
    await insert('j-running', 'running');
    expect((await find())?.jobId).toBe('j-running');
    expect(await find('different-label')).toBeUndefined();
  });

  it('skips a newer failed job and still finds the live one', async() => {
    await insert('j-live', 'parked');
    await db.query(`INSERT INTO agent_jobs (job_id, status, parent_thread_id, tasks, created_at) VALUES ('j-newer-failed', 'failed', 'parent-a', $1::jsonb, to_timestamp($2 / 1000.0))`,
      [JSON.stringify([{ label: 'build-it', status: 'error' }]), NOW - 100]);
    expect((await find())?.jobId).toBe('j-live');
  });
});

describe('AgentJobRepository.recentSpawnJob with a dead task under a live job (PR #4729)', () => {
  // Story: Relaunching a worker whose task errored is never answered with the dead job just because the job row still reads running or completed
  // Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 6, spawn dedupe), review finding S4
  // Catches: the dedupe SQL matching on job status alone, so a retry gets handed a task that already ended in error/stopped/lost/blocked
  it('does not return a job whose only task ended badly, but still returns one whose task is live', async() => {
    const db = new PGlite();
    try {
      await db.exec(`CREATE TABLE agent_jobs (
        job_id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), finished_at TIMESTAMPTZ,
        task_count INTEGER DEFAULT 1, results JSONB DEFAULT '[]'::jsonb, tasks JSONB NOT NULL DEFAULT '[]'::jsonb, error TEXT,
        parent_channel TEXT, parent_thread_id TEXT, parent_agent_id TEXT, visibility TEXT, parent_job_id TEXT, parent_task_index INTEGER,
        parent_job_detached BOOLEAN DEFAULT FALSE, project_task_ids JSONB DEFAULT '[]'::jsonb, completion_delivered_at TIMESTAMPTZ,
        waiting_on_children INTEGER DEFAULT 0, restart_resume_count INTEGER DEFAULT 0, dismissed_at TIMESTAMPTZ,
        stopped_by JSONB, stop_reason TEXT, orphaned_child_notices JSONB DEFAULT '[]'::jsonb)`);
      const repo = new AgentJobRepository({ select: async(sql: string, params?: unknown[]) => (await db.query(sql, params as any[])).rows } as any);
      const insert = (jobId: string, jobStatus: string, taskStatus: string) => db.query(
        `INSERT INTO agent_jobs (job_id, status, parent_thread_id, tasks, created_at) VALUES ($1, $2, 'parent-a', $3::jsonb, to_timestamp($4 / 1000.0))`,
        [jobId, jobStatus, JSON.stringify([{ label: 'build-it', agentId: 'worker', status: taskStatus }]), NOW - 1_000]);
      for (const [index, taskStatus] of ['error', 'stopped', 'lost', 'blocked'].entries()) {
        await insert(`dead-running-${ index }`, 'running', taskStatus);
        await insert(`dead-completed-${ index }`, 'completed', taskStatus);
      }
      expect(await repo.recentSpawnJob('parent-a', undefined, 'build-it', NOW - 30_000)).toBeUndefined();
      await insert('live', 'running', 'running');
      expect((await repo.recentSpawnJob('parent-a', undefined, 'build-it', NOW - 30_000))?.jobId).toBe('live');
    } finally {
      await db.close();
    }
  });
});

describe('SpawnJobCreator after a failed job', () => {
  const task = (label: string): AgentJobTask => ({ agentId: 'worker', label, prompt: 'work', status: 'queued' });

  it('inserts a fresh job when the same-label job just failed, even if the repository hands the failed one back', async() => {
    const jobs: AgentJob[] = [];
    const repository: SpawnJobRepository & { insertJob(job: AgentJob): Promise<void> } = {
      insertJob: async(job: AgentJob) => { jobs.push(job) },
      findInlineReview: async() => undefined,
      // Worst case: the lookup returns the most recent same-label job whatever its status.
      recentSpawnJob: async(_t, _a, label) => [...jobs].reverse().find(job => job.tasks[0].label === label),
    };
    const runtime = new JobRuntimeRegistry();
    const creator = new SpawnJobCreator(
      repository, runtime, { ensureHydrated: async() => {} } as any, clock, new JobIdGenerator(clock),
      new SpawnDedupeGuard(clock), { create: async(job: AgentJob) => { await repository.insertJob(job) } },
    );
    const first = await creator.create([task('build-it')], 'manager', 'parent-a', { parentAgentId: 'manager', dedupeLabel: 'build-it' });
    first.status = 'failed';
    first.tasks[0].status = 'error';
    const retry = await creator.create([task('build-it')], 'manager', 'parent-a', { parentAgentId: 'manager', dedupeLabel: 'build-it' });
    expect(retry.jobId).not.toBe(first.jobId);
    expect(retry.deduplicated).toBeFalsy();
    expect(jobs).toHaveLength(2);
  });
});
