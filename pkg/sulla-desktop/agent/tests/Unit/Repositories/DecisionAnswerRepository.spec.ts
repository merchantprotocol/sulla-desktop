// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { DecisionAnswerRepository } from '../../../repositories/DecisionAnswerRepository';
import { loadThreadStateWith, saveThreadStateWith, type Queryable } from '../../../database/models/ConversationThreadStore';
import type { DecisionRecord } from '@pkg/shared/decisions';

class DecisionAnswerDatabase {
  private database?: PGlite;
  private repository?: DecisionAnswerRepository;

  async start(): Promise<void> {
    this.database = new PGlite();
    await this.database.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
        agent_id TEXT, pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN DEFAULT FALSE,
        source TEXT, deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
        message_count INTEGER DEFAULT 0, last_message_preview TEXT, thread_state JSONB, tags TEXT[] NOT NULL DEFAULT '{}'
      );
      CREATE TABLE human_decisions (id TEXT PRIMARY KEY, status TEXT NOT NULL, record JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now());
      CREATE TABLE agent_inbox_messages (
        message_id TEXT PRIMARY KEY, receiver_channel TEXT NOT NULL, receiver_thread_id TEXT NOT NULL,
        sender TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL, ids JSONB NOT NULL,
        receiver_agent_id TEXT, delivered_at TIMESTAMPTZ, lease_owner TEXT, lease_expires_at TIMESTAMPTZ
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq BIGINT GENERATED ALWAYS AS IDENTITY,
        producer_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, tool_calls JSONB, tool_call_id TEXT,
        tool_name TEXT, tool_result JSONB, model TEXT, status TEXT, meta JSONB,
        kind TEXT NOT NULL, turn_id TEXT, position INTEGER NOT NULL, payload JSONB,
        created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, deleted_at TIMESTAMPTZ, tags TEXT[] NOT NULL DEFAULT '{}'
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

  async insertConversation(row: {
    id: string; threadId?: string | null; type: string; agentId?: string | null; hidden?: boolean;
    source?: string | null; deletedAt?: string | null; lastActiveAt?: string; threadState?: Record<string, unknown> | null;
  }): Promise<void> {
    await this.database!.query(
      `INSERT INTO conversation_history (id, thread_id, type, agent_id, hidden, source, deleted_at, last_active_at, thread_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, COALESCE($8::timestamptz, now()), $9::jsonb)`,
      [row.id, row.threadId ?? null, row.type, row.agentId ?? null, row.hidden ?? false, row.source ?? null,
        row.deletedAt ?? null, row.lastActiveAt ?? null, row.threadState ? JSON.stringify(row.threadState) : null],
    );
  }

  async inboxRows(): Promise<Array<{ receiver_thread_id: string; receiver_agent_id: string | null; body: string; ids: Record<string, unknown> }>> {
    const result = await this.database!.query('SELECT receiver_thread_id, receiver_agent_id, body, ids FROM agent_inbox_messages ORDER BY message_id');
    return result.rows as Array<{ receiver_thread_id: string; receiver_agent_id: string | null; body: string; ids: Record<string, unknown> }>;
  }

  async transcriptRows(): Promise<Array<{ id: string; conversation_id: string; role: string; content: string }>> {
    const result = await this.database!.query('SELECT id, conversation_id, role, content FROM conversation_messages ORDER BY id');
    return result.rows as Array<{ id: string; conversation_id: string; role: string; content: string }>;
  }

  async conversationSummary(id: string): Promise<{ id: string; message_count: number; last_message_preview: string | null } | undefined> {
    const result = await this.database!.query<{ id: string; message_count: number; last_message_preview: string | null }>(
      'SELECT id, message_count, last_message_preview FROM conversation_history WHERE id=$1', [id],
    );
    return result.rows[0];
  }

  queryable(): Queryable {
    return {
      query: async(sql: string, params?: unknown[]) => {
        const result = await this.database!.query(sql, params ?? []);
        return { rows: result.rows, rowCount: result.affectedRows ?? null };
      },
    };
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

  it('writes transcript and receiver_agent_id for a top-level Desktop chat matched by thread_state backendThreadId', async() => {
    // risk: user communication — real Desktop chat tabs store id=tabId, thread_id=uiThreadId, and backendThreadId inside thread_state while the graph row has type='graph'.
    await database.insertConversation({
      id: 'tab-1', type: 'chat', threadId: 't_ui_1', hidden: false, agentId: 'sulla-desktop',
      threadState: { thread: { id: 't_ui_1', backendThreadId: 'thread_backend_1' } },
    });
    await database.insertConversation({
      id: 'thread_backend_1', type: 'graph', threadId: 'thread_backend_1', hidden: false, agentId: 'sulla-desktop',
    });
    const record: DecisionRecord = {
      id: 'desktop-top-level-q1', conversationId: 'thread_backend_1', channel: 'sulla-desktop', title: 'Which approach?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Approach?', options: [{ label: 'Option A' }, { label: 'Option B' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(record);

    const saved = await database.answer({ ...record, answeredBy: { kind: 'human' } },
      [{ question: 'Approach?', selected: ['Option A'] }], 'Option A');

    expect(saved).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued' });
    expect(await database.inboxRows()).toEqual([expect.objectContaining({
      receiver_thread_id: 'thread_backend_1', receiver_agent_id: 'sulla-desktop', body: 'Option A',
    })]);
    expect(await database.transcriptRows()).toEqual([{
      id: 't_ui_1:user_decision-answer:desktop-top-level-q1',
      conversation_id: 'tab-1', role: 'user', content: 'Option A',
    }]);
    expect(await database.conversationSummary('tab-1')).toMatchObject({ id: 'tab-1', message_count: 1, last_message_preview: 'Option A' });
    expect(await database.conversationSummary('thread_backend_1')).toMatchObject({ id: 'thread_backend_1', message_count: 0 });
  });

  it('recovers receiver_agent_id via visible backendThreadId rows and ignores hidden rows', async() => {
    // risk: routing accuracy — when the selected tab lacks agent_id, receiver_origin must fall back to a visible backendThreadId tab and never a hidden row.
    await database.insertConversation({
      id: 'tab-empty', type: 'chat', threadId: 't_ui_2', hidden: false, agentId: null,
      lastActiveAt: '2026-12-10T12:00:00Z',
      threadState: { thread: { id: 't_ui_2', backendThreadId: 'thread_backend_2' } },
    });
    await database.insertConversation({
      id: 'tab-with-agent', type: 'chat', threadId: 't_ui_3', hidden: false, agentId: 'custom-agent',
      lastActiveAt: '2026-12-10T11:00:00Z',
      threadState: { thread: { id: 't_ui_3', backendThreadId: 'thread_backend_2' } },
    });
    await database.insertConversation({
      id: 'tab-hidden', type: 'chat', threadId: 't_ui_hidden', hidden: true, agentId: 'hidden-agent',
      lastActiveAt: '2026-12-10T13:00:00Z',
      threadState: { thread: { id: 't_ui_hidden', backendThreadId: 'thread_backend_2' } },
    });
    const record: DecisionRecord = {
      id: 'desktop-fallback-q2', conversationId: 'thread_backend_2', channel: 'sulla-desktop', title: 'Fallback?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Fallback?', options: [{ label: 'Yes' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(record);

    await database.answer({ ...record, answeredBy: { kind: 'human' } }, [{ question: 'Fallback?', selected: ['Yes'] }], 'Yes');

    expect(await database.inboxRows()).toEqual([expect.objectContaining({
      receiver_thread_id: 'thread_backend_2', receiver_agent_id: 'custom-agent',
    })]);
    expect(await database.transcriptRows()).toEqual([expect.objectContaining({
      conversation_id: 'tab-empty', content: 'Yes',
    })]);
  });

  it('prefers direct id/thread_id match over a newer backendThreadId match even when thread_id is null', async() => {
    // risk: deterministic routing — SQL three-valued logic on NULL thread_id must not outrank a direct id/thread_id chat match.
    await database.insertConversation({
      id: 'tab-indirect', type: 'chat', threadId: null, hidden: false, agentId: 'indirect-agent',
      lastActiveAt: '2026-12-10T13:00:00Z',
      threadState: { thread: { backendThreadId: 'thread_backend_3' } },
    });
    await database.insertConversation({
      id: 'tab-direct', type: 'chat', threadId: 'thread_backend_3', hidden: false, agentId: 'direct-agent',
      lastActiveAt: '2026-12-10T11:00:00Z',
    });
    const record: DecisionRecord = {
      id: 'desktop-direct-q3', conversationId: 'thread_backend_3', channel: 'sulla-desktop', title: 'Direct?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Direct?', options: [{ label: 'Yes' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(record);

    await database.answer({ ...record, answeredBy: { kind: 'human' } }, [{ question: 'Direct?', selected: ['Yes'] }], 'Yes');

    expect(await database.inboxRows()).toEqual([expect.objectContaining({
      receiver_thread_id: 'thread_backend_3', receiver_agent_id: 'direct-agent',
    })]);
    expect(await database.transcriptRows()).toEqual([expect.objectContaining({
      conversation_id: 'tab-direct', content: 'Yes',
    })]);
  });

  it('does not match deleted or hidden chat rows by backendThreadId in eligible_origin or receiver_origin', async() => {
    // risk: tenant/lifecycle isolation — deleted or hidden chats sharing a backendThreadId must never receive transcripts or become receiver_agent_id.
    await database.insertConversation({
      id: 'tab-deleted', type: 'chat', threadId: 't_ui_del', hidden: false, agentId: 'deleted-agent',
      deletedAt: '2026-12-10T12:00:00Z',
      threadState: { thread: { id: 't_ui_del', backendThreadId: 'thread_backend_4' } },
    });
    await database.insertConversation({
      id: 'tab-hidden', type: 'chat', threadId: 't_ui_hid', hidden: true, agentId: 'hidden-agent',
      threadState: { thread: { id: 't_ui_hid', backendThreadId: 'thread_backend_4' } },
    });
    await database.insertConversation({
      id: 'thread_backend_4', type: 'graph', threadId: 'thread_backend_4', hidden: false, agentId: 'graph-agent',
    });
    const record: DecisionRecord = {
      id: 'desktop-closed-q4', conversationId: 'thread_backend_4', channel: 'sulla-desktop', title: 'Closed?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Closed?', options: [{ label: 'Yes' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(record);

    const saved = await database.answer({ ...record, answeredBy: { kind: 'human' } }, [{ question: 'Closed?', selected: ['Yes'] }], 'Yes');

    expect(saved).toMatchObject({ status: 'answered', answerDelivery: 'queued' });
    expect(await database.inboxRows()).toEqual([expect.objectContaining({
      receiver_thread_id: 'thread_backend_4', receiver_agent_id: null,
    })]);
    expect(await database.transcriptRows()).toEqual([]);
    expect(await database.conversationSummary('tab-deleted')).toMatchObject({ message_count: 0 });
    expect(await database.conversationSummary('tab-hidden')).toMatchObject({ message_count: 0 });
  });

  it('does not duplicate the transcript answer row across loadThreadStateWith and saveThreadStateWith on a top-level Desktop chat', async() => {
    // risk: data accuracy — transcript row id must use the tab UI thread prefix so subsequent renderer saves upsert instead of duplicating the answer.
    await database.insertConversation({
      id: 'tab-1', type: 'chat', threadId: 't_ui_1', hidden: false, agentId: 'sulla-desktop',
      threadState: { thread: { id: 't_ui_1', title: 'Top-level chat', backendThreadId: 'thread_backend_1', messages: [] } },
    });
    await database.insertConversation({
      id: 'thread_backend_1', type: 'graph', threadId: 'thread_backend_1', hidden: false, agentId: 'sulla-desktop',
    });
    const record: DecisionRecord = {
      id: 'desktop-roundtrip-q5', conversationId: 'thread_backend_1', channel: 'sulla-desktop', title: 'Confirm plan?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(record);

    await database.answer({ ...record, answeredBy: { kind: 'human' } }, [{ question: 'Proceed?', selected: ['Yes'] }], 'Yes, proceed');

    const db = database.queryable();
    const firstLoad = await loadThreadStateWith(db, 't_ui_1');
    expect(firstLoad).not.toBeNull();
    expect(firstLoad!.thread.messages).toHaveLength(1);
    expect(firstLoad!.thread.messages[0]).toMatchObject({ id: 'user_decision-answer:desktop-roundtrip-q5', text: 'Yes, proceed' });

    await saveThreadStateWith(db, 't_ui_1', firstLoad!);

    const secondLoad = await loadThreadStateWith(db, 't_ui_1');
    expect(secondLoad!.thread.messages).toHaveLength(1);
    expect(await database.transcriptRows()).toEqual([{
      id: 't_ui_1:user_decision-answer:desktop-roundtrip-q5',
      conversation_id: 'tab-1', role: 'user', content: 'Yes, proceed',
    }]);
  });

  it('falls back from thread_id to thread_state ui thread id and then record.conversationId for transcript row id', async() => {
    // risk: backwards compatibility — rows with NULL thread_id must still produce the renderer UI thread prefix when present, or fall back to record.conversationId.
    await database.insertConversation({
      id: 'tab-ui-state-only', type: 'chat', threadId: null, hidden: false, agentId: 'sulla-desktop',
      threadState: { thread: { id: 't_ui_state_only', backendThreadId: 'thread_backend_6' } },
    });
    const recordWithUiState: DecisionRecord = {
      id: 'desktop-prefix-q6', conversationId: 'thread_backend_6', channel: 'sulla-desktop', title: 'Prefix UI?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Prefix?', options: [{ label: 'A' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(recordWithUiState);
    await database.answer({ ...recordWithUiState, answeredBy: { kind: 'human' } }, [{ question: 'Prefix?', selected: ['A'] }], 'Answer A');

    await database.insertConversation({
      id: 'thread_backend_7', type: 'chat', threadId: null, hidden: false, agentId: 'sulla-desktop',
      threadState: null,
    });
    const recordFallback: DecisionRecord = {
      id: 'desktop-prefix-q7', conversationId: 'thread_backend_7', channel: 'sulla-desktop', title: 'Prefix fallback?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Prefix?', options: [{ label: 'B' }] }],
      payload: { answerRoute: 'inbox' },
    };
    await database.insert(recordFallback);
    await database.answer({ ...recordFallback, answeredBy: { kind: 'human' } }, [{ question: 'Prefix?', selected: ['B'] }], 'Answer B');

    expect(await database.transcriptRows()).toEqual([
      { id: 't_ui_state_only:user_decision-answer:desktop-prefix-q6', conversation_id: 'tab-ui-state-only', role: 'user', content: 'Answer A' },
      { id: 'thread_backend_7:user_decision-answer:desktop-prefix-q7', conversation_id: 'thread_backend_7', role: 'user', content: 'Answer B' },
    ]);
  });
});
