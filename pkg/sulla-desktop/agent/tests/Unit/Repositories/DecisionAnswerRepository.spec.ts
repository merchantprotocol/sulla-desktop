// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { DecisionAnswerRepository } from '../../../repositories/DecisionAnswerRepository';
import type { DecisionRecord } from '@pkg/shared/decisions';

class DecisionAnswerDatabase {
  private database?: PGlite;
  private repository?: DecisionAnswerRepository;

  async start(): Promise<void> {
    this.database = new PGlite();
    await this.database.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, agent_id TEXT, hidden BOOLEAN DEFAULT FALSE,
        source TEXT, deleted_at TIMESTAMPTZ, last_active_at TIMESTAMPTZ DEFAULT now(),
        message_count INTEGER DEFAULT 0, last_message_preview TEXT
      );
      CREATE TABLE human_decisions (id TEXT PRIMARY KEY, status TEXT NOT NULL, record JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE agent_inbox_messages (
        message_id TEXT PRIMARY KEY, receiver_channel TEXT NOT NULL, receiver_thread_id TEXT NOT NULL,
        sender TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, ids JSONB NOT NULL,
        receiver_agent_id TEXT, delivered_at TIMESTAMPTZ, lease_owner TEXT, lease_expires_at TIMESTAMPTZ
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
        kind TEXT NOT NULL, position INTEGER NOT NULL, payload JSONB, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
      );
    `);
    this.repository = new DecisionAnswerRepository({
      query: async<T>(sql: string, params?: unknown[]) => (await this.database!.query(sql, params)).rows as T[],
    });
  }

  async insert(record: DecisionRecord): Promise<void> {
    await this.database!.query('INSERT INTO human_decisions (id, status, record) VALUES ($1, $2, $3::jsonb)',
      [record.id, record.status, JSON.stringify(record)]);
  }

  async answer(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>, body: string) {
    return this.repository!.queueLateAnswer(record, answers, body);
  }

  async recordJobAnswer(record: DecisionRecord, answers: NonNullable<DecisionRecord['answers']>) {
    return this.repository!.recordJobAnswer(record, answers);
  }

  async savedRecord(id: string): Promise<DecisionRecord | undefined> {
    const result = await this.database!.query<{ record: DecisionRecord }>('SELECT record FROM human_decisions WHERE id=$1', [id]);
    return result.rows[0]?.record;
  }

  async inboxRows(): Promise<Array<{ receiver_thread_id: string; body: string; ids: Record<string, unknown> }>> {
    const result = await this.database!.query('SELECT receiver_thread_id, body, ids FROM agent_inbox_messages ORDER BY message_id');
    return result.rows as Array<{ receiver_thread_id: string; body: string; ids: Record<string, unknown> }>;
  }

  async close(): Promise<void> {
    await this.database?.close();
    this.database = undefined;
    this.repository = undefined;
  }
}

const rootAnswer = { kind: 'agent' as const, threadId: 'root-thread', agentId: 'product-owner', label: 'Product Owner' };
const parentAnswer = { kind: 'agent' as const, threadId: 'parent-thread', agentId: 'coding-manager', label: 'Coding Manager' };

function pendingQuestion(): DecisionRecord {
  return {
    id: 'decision-first-winner', conversationId: 'asker-thread', channel: 'sulla-desktop', title: 'Which route?',
    kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
    questions: [{ question: 'Which route?', options: [{ label: 'A' }, { label: 'B' }] }],
    route: {
      authority: 'human', holderIndex: 0, holderSince: 1, history: [],
      chain: [
        { threadId: 'parent-thread', channel: 'manager-channel', agentId: 'coding-manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'product-owner', jobId: 'root-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
      ],
    },
    payload: { askerJobId: 'asker-job', askerTaskIndex: '2' },
  } as DecisionRecord;
}

describe('DecisionAnswerRepository', () => {
  let database: DecisionAnswerDatabase;

  beforeEach(async() => {
    database = new DecisionAnswerDatabase();
    await database.start();
  });

  afterEach(async() => { await database.close() });

  it('lets any persisted ancestor answer once without a chat header, and preserves the first winner', async() => {
    // risk: authorization, routing and idempotency — a non-holder ancestor must reach the asker mailbox without a chat preflight, and no later answer can overwrite the winner.
    const record = pendingQuestion();
    await database.insert(record);

    const first = await database.answer({ ...record, answeredBy: rootAnswer }, [{ question: 'Which route?', selected: ['B'] }], 'root answer');
    const second = await database.answer({ ...record, answeredBy: parentAnswer }, [{ question: 'Which route?', selected: ['A'] }], 'parent answer');

    expect(first).toMatchObject({ status: 'answered', answeredBy: rootAnswer, answers: [{ question: 'Which route?', selected: ['B'] }] });
    expect(second).toBeUndefined();
    expect(await database.savedRecord(record.id)).toMatchObject({ status: 'answered', answeredBy: rootAnswer, answers: [{ selected: ['B'] }] });
    expect(await database.inboxRows()).toEqual([expect.objectContaining({
      receiver_thread_id: 'asker-thread', body: 'root answer', ids: expect.objectContaining({ threadId: 'asker-thread' }),
    })]);
  });

  it('refuses an answering thread outside the persisted ancestor chain without settling or delivering', async() => {
    // risk: authorization — removing holder exclusivity must not turn the saved route into permission for an unrelated thread.
    const record = pendingQuestion();
    await database.insert(record);

    const outsider = await database.answer({ ...record, answeredBy: { kind: 'agent', threadId: 'outsider-thread', agentId: 'other' } },
      [{ question: 'Which route?', selected: ['A'] }], 'outsider answer');

    expect(outsider).toBeUndefined();
    expect(await database.savedRecord(record.id)).toMatchObject({ status: 'pending' });
    expect(await database.inboxRows()).toHaveLength(0);
  });

  it('records a job answer from a non-holder ancestor even when the asker has no chat row', async() => {
    // risk: worker liveness and authorization — the task mailbox path must accept a verified ancestor without requiring a visible transcript or current-holder match.
    const record = pendingQuestion();
    await database.insert(record);

    const answered = await database.recordJobAnswer({ ...record, answeredBy: rootAnswer }, [{ question: 'Which route?', selected: ['B'] }]);
    const duplicate = await database.recordJobAnswer({ ...record, answeredBy: parentAnswer }, [{ question: 'Which route?', selected: ['A'] }]);

    expect(answered).toMatchObject({ status: 'answered', answerDelivery: 'queued', answeredBy: rootAnswer, answers: [{ selected: ['B'] }] });
    expect(duplicate).toBeUndefined();
    expect(await database.savedRecord(record.id)).toMatchObject({ status: 'answered', answerDelivery: 'queued', answeredBy: rootAnswer });
    expect(await database.inboxRows()).toHaveLength(0);
  });
});
