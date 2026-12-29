// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { randomUUID } from 'node:crypto';

import { PostgresConnection } from '@sulla/foundation/postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentJobMessagingRepository } from '../../../app/Repositories/AgentJobMessagingRepository';
import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { TestDatabase } from '../../Support/TestDatabase';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('AgentJobMessagingRepository', () => {
  const database = new TestDatabase();
  const capturedQueries: string[] = [];
  let jobs: AgentJobRepository;
  let messages: AgentJobMessagingRepository;

  beforeAll(async() => {
    await database.initialize();
    const connection = new PostgresConnection({ query: async(sql, bindings) => {
      capturedQueries.push(sql);
      const rows = await database.query(sql, [...(bindings ?? [])]);
      return { rows, rowCount: rows.length };
    } });
    jobs = new AgentJobRepository(connection);
    messages = new AgentJobMessagingRepository(connection);
  }, 60_000);
  afterAll(async() => database.dispose());

  it('round-trips messages and makes delivery acknowledgement idempotent', async() => {
    // risk: duplicate delivery of parent-to-worker instructions
    await jobs.insertJob({ jobId: 'message-idempotency', status: 'running', createdAt: Date.now(),
      finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
      tasks: [{ agentId: 'worker', label: 'lane', prompt: 'work', status: 'running', threadId: 'message-thread' }] });
    const target = (await messages.targetsForJob('message-idempotency'))[0];
    const queued = await messages.queueMessage(target, 'continue', 'decision');
    expect(queued.messageKind).toBe('decision');
    capturedQueries.length = 0;
    expect(await messages.pendingMessagesForThread('message-thread')).toMatchObject([{ message: 'continue', messageKind: 'decision' }]);
    // The message lookup is followed by a consumed-input check; assert on the lookup itself.
    const lookupSql = capturedQueries.find(sql => sql.includes('JOIN agent_job_messages'))!;
    expect(lookupSql).toBeDefined();
    expect(lookupSql).toContain('WITH candidate_tasks AS MATERIALIZED');
    expect(lookupSql).toContain('FROM agent_job_tasks');
    expect(lookupSql).toContain('WHERE thread_id = $1 AND thread_id IS NOT NULL');
    expect(lookupSql).not.toMatch(/jsonb_array_elements\s*\(\s*j\.tasks/i);
    await messages.markMessagesDelivered([queued.id], 'message-thread');
    await database.query("UPDATE agent_job_messages SET delivered_at = TIMESTAMP '2000-01-01 00:00:00' WHERE id = $1", [queued.id]);
    const [{ delivered_at: firstDelivery }] = await database.query<{ delivered_at: Date }>('SELECT delivered_at FROM agent_job_messages WHERE id = $1', [queued.id]);
    await messages.markMessagesDelivered([queued.id], 'message-thread');
    expect(await messages.pendingMessagesForThread('message-thread')).toEqual([]);
    const [{ delivered_at: secondDelivery }] = await database.query<{ delivered_at: Date }>('SELECT delivered_at FROM agent_job_messages WHERE id = $1', [queued.id]);
    expect(secondDelivery.getTime()).toBe(firstDelivery.getTime());

    await jobs.insertJob({ jobId: 'message-finished-task', status: 'running', createdAt: Date.now(), finishedAt: null,
      taskCount: 1, results: [], visibility: 'hidden',
      tasks: [{ agentId: 'worker', label: 'finished lane', prompt: 'work', status: 'completed', threadId: 'message-finished-thread' }] });
    await database.query("UPDATE agent_jobs SET status='completed', finished_at=NOW() WHERE job_id=$1", ['message-finished-task']);
    await messages.queueMessage({ jobId: 'message-finished-task', taskIndex: 0, jobStatus: 'completed', taskStatus: 'completed',
      threadId: 'message-finished-thread', parentJobId: null }, 'must not be delivered');
    expect(await messages.pendingMessagesForThread('message-finished-thread')).toEqual([]);
  });

  it('looks up live and finished tasks through the thread index and selects the newest duplicate', async() => {
    // risk: routing correctness — all task metadata must come from the exact indexed task, including terminal tasks and reused thread IDs.
    const suffix = `task-target-${ randomUUID() }`;
    const liveJobId = `${ suffix }-live-job`;
    const finishedJobId = `${ suffix }-finished-job`;
    const olderJobId = `${ suffix }-older-job`;
    const latestJobId = `${ suffix }-latest-job`;
    const liveThread = `${ suffix }-live`;
    const finishedThread = `${ suffix }-finished`;
    const sharedThread = `${ suffix }-shared`;
    const now = Date.now();
    const insertJob = (jobId: string, createdAt: number, tasks: any[]) => jobs.insertJob({
      jobId, status: 'running', createdAt, finishedAt: null, taskCount: tasks.length,
      results: [], visibility: 'hidden', parentChannel: 'sulla-desktop', parentThreadId: `${ suffix }-parent`, tasks,
    } as any);

    await insertJob(liveJobId, now - 3_000, [{ agentId: 'worker', label: 'live lane', prompt: 'work', status: 'running', threadId: liveThread, spawnMode: 'async' }]);
    await insertJob(finishedJobId, now - 2_000, [{ agentId: 'worker', label: 'finished lane', prompt: 'work', status: 'completed', threadId: finishedThread, spawnMode: 'sync' }]);
    await database.query("UPDATE agent_jobs SET status='completed', finished_at=to_timestamp($2 / 1000.0) WHERE job_id=$1", [finishedJobId, now - 2_000]);
    await insertJob(olderJobId, now - 1_000, [{ agentId: 'older', label: 'older lane', prompt: 'work', status: 'running', threadId: sharedThread, spawnMode: 'sync' }]);
    await insertJob(latestJobId, now, [
      { agentId: 'other', label: 'other lane', prompt: 'work', status: 'running', threadId: `${ suffix }-other` },
      { agentId: 'latest', label: 'latest lane', prompt: 'work', status: 'running', threadId: sharedThread, spawnMode: 'async' },
    ]);

    capturedQueries.length = 0;
    expect(await messages.taskForThread(liveThread)).toMatchObject({
      jobId: liveJobId, jobStatus: 'running', taskIndex: 0, taskStatus: 'running', threadId: liveThread,
      parentChannel: 'sulla-desktop', parentThreadId: `${ suffix }-parent`, spawnMode: 'async',
      label: 'live lane', agentId: 'worker',
    });
    const lookupSql = capturedQueries.at(-1)!;
    expect(lookupSql).toContain('WITH candidate_tasks AS MATERIALIZED');
    expect(lookupSql).toContain('FROM agent_job_tasks');
    expect(lookupSql).toContain('WHERE thread_id = $1 AND thread_id IS NOT NULL');
    expect(lookupSql).toContain('ORDER BY j.created_at DESC, candidate.task_index ASC');
    expect(lookupSql).not.toMatch(/jsonb_array_elements\s*\(\s*j\.tasks/i);

    expect(await messages.taskForThread(finishedThread)).toMatchObject({
      jobId: finishedJobId, jobStatus: 'completed', taskIndex: 0, taskStatus: 'completed', threadId: finishedThread,
      spawnMode: 'sync', label: 'finished lane', agentId: 'worker',
    });
    expect(await messages.taskForThread(sharedThread)).toMatchObject({
      jobId: latestJobId, taskIndex: 1, taskStatus: 'running', threadId: sharedThread,
      spawnMode: 'async', label: 'latest lane', agentId: 'latest',
    });
    await expect(messages.taskForThread(`${ suffix }-missing`)).resolves.toBeNull();
  });

});

describe('AgentJobMessagingRepository taskForThread visibility projection', () => {
  it('projects visibility, promotedToTab, and visible fields from candidate_tasks without querying parent_job_detached', async() => {
    // risk: routing — promoted/tab task visibility must surface consistently on AgentJobTaskTarget.
    const calls: Array<{ sql: string; bindings: readonly unknown[] | undefined }> = [];
    const connection = new PostgresConnection({
      query: async(sql, bindings) => {
        calls.push({ sql, bindings });
        return {
          rows: [{
            job_id: 'job-tab',
            task_index: 0,
            job_status: 'running',
            task_status: 'running',
            thread_id: 'tab-thread',
            parent_channel: 'sulla-desktop',
            parent_thread_id: 'root-thread',
            parent_job_id: null,
            label: 'Spin-off lead',
            agent_id: 'builder',
            spawn_mode: 'async',
            visibility: 'tab',
            promoted_to_tab: true,
            visible: true,
          }],
          rowCount: 1,
        } as any;
      },
    });
    const repo = new AgentJobMessagingRepository(connection);

    await expect(repo.taskForThread('tab-thread')).resolves.toMatchObject({
      jobId: 'job-tab',
      taskIndex: 0,
      visibility: 'tab',
      promotedToTab: true,
      visible: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('COALESCE(candidate.visibility, j.visibility) AS visibility');
    expect(calls[0].sql).toContain(`COALESCE(((j.tasks -> candidate.task_index)->>'promotedToTab')::boolean, FALSE) AS promoted_to_tab`);
    expect(calls[0].sql).toContain(`(j.visibility = 'tab' OR candidate.visibility = 'tab' OR COALESCE(((j.tasks -> candidate.task_index)->>'promotedToTab')::boolean, FALSE)) AS visible`);
    expect(calls[0].sql).not.toContain('parent_job_detached');
    expect(calls[0].bindings).toEqual(['tab-thread']);
  });
});
