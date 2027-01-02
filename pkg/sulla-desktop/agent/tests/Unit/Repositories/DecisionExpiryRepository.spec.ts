// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { DecisionExpiryRepository } from '../../../repositories/DecisionExpiryRepository';
import type { DecisionRecord } from '@pkg/shared/decisions';

describe('DecisionExpiryRepository orphaned worker questions', () => {
  let database: PGlite;
  let repository: DecisionExpiryRepository;

  beforeAll(async() => {
    database = new PGlite();
    await database.exec(`
      CREATE TABLE human_decisions (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL,
        record JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE agent_jobs (job_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL);
      CREATE TABLE agent_job_tasks (
        job_id TEXT NOT NULL, task_index INTEGER NOT NULL, task_status TEXT NOT NULL, thread_id TEXT
      );
    `);
    repository = new DecisionExpiryRepository({
      query: async<T>(sql: string, params?: unknown[]) => (await database.query<T>(sql, params as any[])).rows,
    });
  }, 60_000);

  afterAll(async() => { await database?.close() });
  beforeEach(async() => { await database.exec('TRUNCATE human_decisions, agent_job_tasks, agent_jobs') });

  const makeQuestion = (id: string, conversationId: string, channel: string, patch: Partial<DecisionRecord> = {}): DecisionRecord => ({
    id, conversationId, channel, kind: 'question', status: 'pending', title: id, createdAt: Date.now(), expiresAt: Date.now() + 60_000,
    questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
    payload: { answerRoute: 'inbox', askedVia: 'ask_user_question' },
    ...patch,
  });

  const insert = async(record: DecisionRecord) => database.query(
    'INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
    [record.id, 'current-session', record.status, JSON.stringify(record)],
  );

  it('expires only orphaned worker inbox questions and preserves root chats, live askers, and Files approvals', async() => {
    // risk: user consent — stale worker questions leave the decision inbox, while live askers, root chats, and publish approvals remain actionable.
    const now = Date.now();
    const routeQuestion = makeQuestion('orphan-route', 'thread_1797396279948_0', 'unknown-worker', {
      route: { authority: 'any', holderIndex: 0, holderSince: now, history: [], chain: [
        { threadId: 'manager-thread', channel: 'sulla-desktop', agentId: 'manager', jobId: 'manager-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
      ] },
    });
    const records = [
      makeQuestion('orphan-channel', 'thread_1797993165740_1', 'test-implementer'),
      routeQuestion,
      makeQuestion('top-level-chat', 'thread_root_chat', 'sulla-desktop'),
      makeQuestion('top-level-account-manager', 'thread_account_manager', 'account-manager'),
      makeQuestion('top-level-mobile-relay', 'thread_mobile_relay', 'mobile-relay'),
      makeQuestion('top-level-heartbeat', 'thread_heartbeat', 'heartbeat'),
      makeQuestion('live-worker', 'thread_live_worker', 'codex-sol-worker'),
      {
        id: 'files-publish-approval', conversationId: 'thread_files_worker', channel: 'test-implementer',
        kind: 'approval', status: 'pending', title: 'Publish file?', createdAt: now, expiresAt: now + 60_000,
        payload: { filesPublishRequestId: 'publish-request-1' },
      } as DecisionRecord,
    ];
    await database.query('INSERT INTO agent_jobs(job_id,created_at) VALUES($1,$2)', ['live-job', new Date(now).toISOString()]);
    await database.query('INSERT INTO agent_job_tasks(job_id,task_index,task_status,thread_id) VALUES($1,$2,$3,$4)', [
      'live-job', 0, 'running', 'thread_live_worker',
    ]);
    for (const record of records) await insert(record);

    const expired = await repository.expireOpenDecisions('current-session', now);

    expect(expired.map(record => record.id).sort()).toEqual(['orphan-channel', 'orphan-route']);
    expect(expired).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'orphan-channel', status: 'expired', expiredReason: 'asker_ended' }),
      expect.objectContaining({ id: 'orphan-route', status: 'expired', expiredReason: 'asker_ended' }),
    ]));
    for (const id of ['top-level-chat', 'top-level-account-manager', 'top-level-mobile-relay', 'top-level-heartbeat', 'live-worker', 'files-publish-approval']) {
      const { rows } = await database.query<{ status: string; record: DecisionRecord }>('SELECT status,record FROM human_decisions WHERE id=$1', [id]);
      expect(rows[0]).toMatchObject({ status: 'pending', record: { status: 'pending' } });
    }
  });

  it('keeps synthetic top-level chat askers alive in scoped reads and the global sweep', async() => {
    // risk: consent — a root-chat question or human-action task must not be discarded because its synthetic chat id has no agent_job_tasks row.
    const now = Date.now();
    const records = [
      makeQuestion('scoped-chat-question', 'root-chat-scope', 'sulla-desktop', {
        requestedBy: { agentId: 'sulla-desktop', jobId: 'chat-root-chat-scope', taskIndex: 0 },
        payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'chat-root-chat-scope', askerTaskIndex: '0' },
      }),
      makeQuestion('scoped-chat-task', 'root-chat-scope', 'sulla-desktop', {
        requestedBy: { agentId: 'sulla-desktop', jobId: 'chat-root-chat-scope', taskIndex: 0 },
        questions: [{ question: 'Sign in on Mac', task: true, command: 'open settings', options: [{ label: 'Done' }] }],
        payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', task: true, askerJobId: 'chat-root-chat-scope', askerTaskIndex: '0' },
      }),
      makeQuestion('sweep-chat-question', 'root-chat-sweep', 'heartbeat', {
        requestedBy: { agentId: 'heartbeat', jobId: 'chat-root-chat-sweep', taskIndex: 0 },
        payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'chat-root-chat-sweep', askerTaskIndex: '0' },
      }),
      makeQuestion('sweep-chat-task', 'root-chat-sweep', 'heartbeat', {
        requestedBy: { agentId: 'heartbeat', jobId: 'chat-root-chat-sweep', taskIndex: 0 },
        questions: [{ question: 'Confirm the local change', task: true, options: [{ label: 'Done' }] }],
        payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', task: true, askerTaskIndex: '0' },
      }),
    ];
    for (const record of records) await insert(record);

    await expect(repository.expireOpenDecisions('current-session', now, { conversationId: 'root-chat-scope' })).resolves.toEqual([]);
    await expect(repository.expireOpenDecisions('current-session', now)).resolves.toEqual([]);
    for (const record of records) {
      const { rows } = await database.query<{ status: string; record: DecisionRecord }>(
        'SELECT status,record FROM human_decisions WHERE id=$1', [record.id]);
      expect(rows[0]).toMatchObject({ status: 'pending', record: { status: 'pending' } });
    }
  });

  it('still expires ended and missing delegated askers, and leaves a live delegated task alone', async() => {
    // risk: liveness — real delegated questions must stop accepting answers when their exact task ends or disappears.
    const now = Date.now();
    const ended = makeQuestion('delegated-ended', 'worker-ended-thread', 'codex-sol-worker', {
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'agent-job-ended', askerTaskIndex: '2' },
    });
    const missing = makeQuestion('delegated-missing', 'worker-missing-thread', 'test-implementer', {
      requestedBy: { agentId: 'worker', jobId: 'agent-job-missing', taskIndex: 1 },
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'agent-job-missing', askerTaskIndex: '1' },
    });
    const live = makeQuestion('delegated-live', 'worker-live-thread', 'codex-sol-worker', {
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'agent-job-live', askerTaskIndex: '0' },
    });
    await database.query('INSERT INTO agent_jobs(job_id,created_at) VALUES($1,$2),($3,$2)', [
      'agent-job-ended', new Date(now).toISOString(), 'agent-job-live',
    ]);
    await database.query('INSERT INTO agent_job_tasks(job_id,task_index,task_status,thread_id) VALUES($1,$2,$3,$4),($5,$6,$7,$8)', [
      'agent-job-ended', 2, 'completed', 'worker-ended-thread', 'agent-job-live', 0, 'parked', 'worker-live-thread',
    ]);
    for (const record of [ended, missing, live]) await insert(record);

    const expired = await repository.expireOpenDecisions('current-session', now);
    expect(expired.map(record => record.id).sort()).toEqual(['delegated-ended', 'delegated-missing']);
    expect(expired).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'delegated-ended', expiredReason: 'asker_ended' }),
      expect.objectContaining({ id: 'delegated-missing', expiredReason: 'asker_ended' }),
    ]));
    await expect(repository.expireOpenDecisions('current-session', now, { conversationId: 'worker-live-thread' })).resolves.toEqual([]);
  });

  it('keeps the 24-hour question policy and publish-approval deadline policy unchanged', async() => {
    // risk: stale state and consent — old questions age out, while an old Files approval remains governed by its explicit deadline.
    const now = Date.now();
    const staleAt = now - 24 * 60 * 60 * 1000 - 1;
    const staleQuestion = makeQuestion('stale-question', 'thread-stale-question', 'sulla-desktop', {
      createdAt: staleAt,
      expiresAt: now + 60_000,
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question' },
    });
    const staleTask = makeQuestion('stale-task', 'thread-stale-task', 'sulla-desktop', {
      createdAt: staleAt,
      expiresAt: now + 60_000,
      questions: [{ question: 'Complete the task', task: true, options: [{ label: 'Done' }] }],
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', task: true },
    });
    const oldPublishApproval = {
      id: 'old-publish-approval', conversationId: 'thread-old-publish', channel: 'sulla-desktop', kind: 'approval', status: 'pending',
      title: 'Publish?', createdAt: now - 7 * DecisionExpiryRepository.STALE_QUESTION_MS, expiresAt: now + 60_000,
      payload: { filesPublishRequestId: 'publish-request-old', askerJobId: 'chat-thread-old-publish', askerTaskIndex: '0' },
    } as DecisionRecord;
    for (const record of [staleQuestion, staleTask, oldPublishApproval]) await insert(record);

    const expired = await repository.expireOpenDecisions('current-session', now);
    expect(expired.map(record => [record.id, record.expiredReason]).sort(([left], [right]) => String(left).localeCompare(String(right)))).toEqual([
      ['stale-question', 'stale_question'],
      ['stale-task', 'stale_question'],
    ]);
    const { rows } = await database.query<{ status: string; record: DecisionRecord }>(
      'SELECT status,record FROM human_decisions WHERE id=$1', [oldPublishApproval.id]);
    expect(rows[0]).toMatchObject({ status: 'pending', record: { status: 'pending' } });
  });

  it('expires elapsed quota-wait questions but keeps active quota waits pending', async() => {
    // risk: stale state and user attention — expired provider waits leave Decide without discarding a still-active wait.
    const now = Date.now();
    const elapsed = makeQuestion('quota-wait-elapsed', 'root-chat-quota-elapsed', 'sulla-desktop', {
      createdAt: now,
      expiresAt: now + 60_000,
      attention: 'active',
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', quotaWait: { providerId: 'claude-code', untilMs: now } },
    });
    const active = makeQuestion('quota-wait-active', 'root-chat-quota-active', 'sulla-desktop', {
      createdAt: now,
      expiresAt: now + 60_000,
      attention: 'active',
      payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', quotaWait: { providerId: 'codex', untilMs: now + 1 } },
    });
    await insert(elapsed);
    await insert(active);

    const expired = await repository.expireOpenDecisions('current-session', now);

    expect(expired).toEqual([
      expect.objectContaining({ id: elapsed.id, status: 'expired', expiredReason: 'stale_question' }),
    ]);
    expect(expired[0]).not.toHaveProperty('attention');
    const { rows } = await database.query<{ status: string; record: DecisionRecord }>(
      'SELECT status,record FROM human_decisions WHERE id=$1', [active.id]);
    expect(rows[0]).toMatchObject({ status: 'pending', record: { status: 'pending', attention: 'active' } });
  });
});
