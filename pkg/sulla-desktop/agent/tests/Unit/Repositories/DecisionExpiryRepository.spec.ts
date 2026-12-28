// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
});
