// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { QuestionChatSyncRepository } from '../../../repositories/QuestionChatSyncRepository';
import { DecisionService } from '../../../services/DecisionService';
import { QuestionChatSyncService } from '../../../services/QuestionChatSyncService';
import type { DecisionRecord } from '@pkg/shared/decisions';

class QuestionChatSyncFixture {
  private database?: PGlite;
  pendingDecisions!: PendingDecisionRepository;
  chatSyncRepo!: QuestionChatSyncRepository;
  service!: DecisionService;
  changed: DecisionRecord[] = [];
  private nowMs = 10_000;

  async start(): Promise<void> {
    this.database = new PGlite();
    await this.database.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY,
        thread_id TEXT,
        type TEXT NOT NULL DEFAULT 'chat',
        agent_id TEXT,
        hidden BOOLEAN DEFAULT FALSE,
        source TEXT,
        deleted_at TIMESTAMPTZ,
        last_active_at TIMESTAMPTZ DEFAULT now(),
        message_count INTEGER DEFAULT 0,
        last_message_preview TEXT
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
        seq BIGINT GENERATED ALWAYS AS IDENTITY,
        role TEXT NOT NULL,
        content TEXT,
        kind TEXT,
        position INTEGER DEFAULT 0,
        source TEXT,
        meta JSONB NOT NULL DEFAULT '{}'::jsonb,
        payload JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        deleted_at TIMESTAMPTZ
      );
      CREATE TABLE human_decisions (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT 'test-session',
        status TEXT NOT NULL,
        record JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE agent_jobs (
        job_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'running',
        parent_thread_id TEXT,
        parent_channel TEXT,
        parent_job_id TEXT,
        visibility TEXT,
        tasks JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE agent_job_tasks (
        job_id TEXT NOT NULL,
        task_index INTEGER NOT NULL,
        thread_id TEXT,
        label TEXT,
        agent_id TEXT,
        visibility TEXT,
        task_status TEXT,
        PRIMARY KEY (job_id, task_index)
      );
      CREATE TABLE agent_inbox_messages (
        message_id TEXT PRIMARY KEY,
        receiver_channel TEXT NOT NULL,
        receiver_thread_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        ids JSONB NOT NULL,
        receiver_agent_id TEXT,
        delivered_at TIMESTAMPTZ,
        lease_owner TEXT,
        lease_expires_at TIMESTAMPTZ
      );
    `);

    const client = {
      query: async<T>(sql: string, params?: unknown[]) => (await this.database!.query(sql, params)).rows as T[],
    };
    this.chatSyncRepo = new QuestionChatSyncRepository(client);
    this.pendingDecisions = new PendingDecisionRepository(client, undefined, undefined, undefined, this.chatSyncRepo);
    const decisions = {
      insert: async(record: DecisionRecord, sessionId: string) => {
        await this.database!.query(
          'INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
          [record.id, sessionId, record.status, JSON.stringify(record)],
        );
      },
      settle: async() => false,
      expirePending: async() => undefined,
      expireUnavailableApprovals: async() => [],
      listRecent: async() => [],
    };
    const syncService = new QuestionChatSyncService(
      this.pendingDecisions,
      this.chatSyncRepo,
      {
        changed: record => this.changed.push(record),
        release: () => undefined,
      },
      { now: () => this.nowMs },
    );
    this.service = new DecisionService(undefined, {
      decisions:          decisions as any,
      pendingDecisions:   this.pendingDecisions,
      questionChatSyncRepo: this.chatSyncRepo,
      routeResolver:      { resolve: vi.fn(async() => []) } as any,
      cardTargets:        { resolve: vi.fn(async(record: DecisionRecord) => ({ threadId: record.conversationId, channel: record.channel })) } as any,
      cardWriter:         { deliver: vi.fn(async() => true), replay: vi.fn(async() => []) } as any,
      cardBackfillStore:  { listOpenWithoutCard: async() => [], upsert: async() => true } as any,
      escalation:         { start: vi.fn(async() => undefined), reconcile: vi.fn(async() => undefined) } as any,
    });
    // Also expose direct syncService helper when needed; wire service.subscribe to capture all broadcasts.
    void syncService;
    this.service.subscribe(record => this.changed.push(record));
  }

  async addConversation(id: string, threadId: string, opts: { deleted?: boolean } = {}): Promise<void> {
    await this.database!.query(
      'INSERT INTO conversation_history (id, thread_id, deleted_at) VALUES ($1, $2, $3)',
      [id, threadId, opts.deleted ? new Date() : null],
    );
  }

  async addMessage(input: {
    id: string;
    conversationId: string;
    role?: string;
    content?: string;
    kind?: string | null;
    source?: string | null;
    meta?: Record<string, unknown>;
    payload?: Record<string, unknown> | null;
    createdAtMs?: number;
    deleted?: boolean;
  }): Promise<void> {
    const createdAt = input.createdAtMs !== undefined ? new Date(input.createdAtMs) : new Date();
    await this.database!.query(
      `INSERT INTO conversation_messages (id, conversation_id, role, content, kind, source, meta, payload, created_at, deleted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
      [
        input.id,
        input.conversationId,
        input.role ?? 'user',
        input.content ?? 'Option B',
        input.kind === undefined ? 'user' : input.kind,
        input.source ?? null,
        JSON.stringify(input.meta ?? {}),
        input.payload === undefined ? null : JSON.stringify(input.payload),
        createdAt,
        input.deleted ? new Date() : null,
      ],
    );
  }

  async insertDecision(record: DecisionRecord): Promise<void> {
    await this.database!.query(
      'INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [record.id, 'test-session', record.status, JSON.stringify(record)],
    );
  }

  async readDecision(id: string): Promise<DecisionRecord | undefined> {
    return this.pendingDecisions.findById(id);
  }

  async inboxCount(): Promise<number> {
    const res = await this.database!.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM agent_inbox_messages');
    return Number(res.rows[0]?.count ?? 0);
  }

  async messageCount(): Promise<number> {
    const res = await this.database!.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM conversation_messages');
    return Number(res.rows[0]?.count ?? 0);
  }

  async close(): Promise<void> {
    await this.database?.close();
    this.database = undefined;
  }
}

function makeQuestion(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id:             'q-1',
    conversationId: 'thread-1',
    channel:        'sulla-desktop',
    title:          'Which option?',
    kind:           'question',
    status:         'pending',
    attention:      'active',
    createdAt:      1_700_000_000_000,
    expiresAt:      1_700_001_800_000,
    questions:      [{ question: 'Which option?', options: [{ label: 'Option A' }, { label: 'Option B' }] }],
    payload:        { answerRoute: 'inbox', existingKey: 'preserved' },
    ...overrides,
  };
}

describe('QuestionChatSync (PGlite repository + DecisionService)', () => {
  let fx: QuestionChatSyncFixture;

  beforeEach(async() => {
    fx = new QuestionChatSyncFixture();
    await fx.start();
  });

  afterEach(async() => {
    await fx.close();
  });

  it('settles an open plain question after a real human chat reply without creating duplicate inbox or transcript rows', async() => {
    // risk: data accuracy & duplicate delivery — resolving a chat-answered card must sync UI state without re-triggering inbox delivery.
    await fx.addConversation('conv-header-1', 'thread-1');
    const card = makeQuestion({
      route: {
        authority:   'any',
        chain:       [{ threadId: 'thread-1', channel: 'sulla-desktop', agentId: 'human', kind: 'human' }],
        holderIndex: 0,
        holderSince: 1_700_000_000_000,
        history:     [],
      },
    });
    await fx.insertDecision(card);
    await fx.addMessage({
      id:             'thread-1:msg-human-1',
      conversationId: 'conv-header-1',
      content:        'Option B please',
      payload:        { id: 'msg-human-1', kind: 'user', text: 'Option B please', createdAt: card.createdAt + 500 },
      createdAtMs:    card.createdAt + 500,
    });

    const beforeMsgCount = await fx.messageCount();
    const res = await fx.service.resolveQuestionInChat('thread-1', {
      decisionId:    card.id,
      answerSummary: 'Option B',
    });

    expect(res.settled).toBe(true);
    const saved = await fx.readDecision(card.id);
    expect(saved).toMatchObject({
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      answers:        [{ question: 'Which option?', selected: ['Option B'] }],
      payload:        { answerRoute: 'inbox', existingKey: 'preserved', answeredInChat: true },
    });
    expect(saved?.settledAt).toBeTypeOf('number');
    expect(saved?.route?.history).toHaveLength(1);
    expect(saved?.route?.history[0]).toMatchObject({ threadId: 'thread-1', agentId: 'human', action: 'answered' });
    expect(await fx.inboxCount()).toBe(0);
    expect(await fx.messageCount()).toBe(beforeMsgCount);
    expect(fx.changed.some(item => item.id === card.id && item.status === 'answered')).toBe(true);
  });

  it('matches human replies via created_at when payload.createdAt is absent and releases live waiters', async() => {
    // risk: liveness — in-process waiters must release with the resolved answers when a card is synced from chat.
    await fx.addConversation('thread-wait', 'thread-wait');
    const { record, result } = await fx.service.request({
      kind:           'question',
      title:          'Pick one',
      conversationId: 'thread-wait',
      channel:        'sulla-desktop',
      questions:      [{ question: 'Pick one', options: [{ label: 'One' }, { label: 'Two' }] }],
      payload:        { answerRoute: 'inbox' },
    }, 60_000);
    await fx.addMessage({
      id:             'msg-no-payload',
      conversationId: 'thread-wait',
      kind:           null,
      payload:        null,
      createdAtMs:    record.createdAt + 2_000,
    });

    const outcome = await fx.service.resolveQuestionInChat('thread-wait', {
      decisionId:    record.id,
      answerSummary: 'Two',
    });

    expect(outcome.settled).toBe(true);
    await expect(result).resolves.toMatchObject({
      status:     'answered',
      answeredBy: { kind: 'human', via: 'chat' },
      answers:    [{ question: 'Pick one', selected: ['Two'] }],
    });
  });

  it('refuses resolution before a real human reply arrives or when only earlier messages exist', async() => {
    // risk: consent — an agent must never unilaterally close a question before the human speaks after the card was created.
    await fx.addConversation('conv-1', 'thread-1');
    const card = makeQuestion();
    await fx.insertDecision(card);

    expect(await fx.service.resolveQuestionInChat('thread-1', { decisionId: card.id, answerSummary: 'Option A' }))
      .toMatchObject({ settled: false });

    // Human message BEFORE or AT exact card.createdAt must not satisfy the guard.
    await fx.addMessage({
      id:             'thread-1:before',
      conversationId: 'conv-1',
      payload:        { id: 'before', kind: 'user', text: 'earlier', createdAt: card.createdAt - 1 },
      createdAtMs:    card.createdAt - 1,
    });
    await fx.addMessage({
      id:             'thread-1:same-ms',
      conversationId: 'conv-1',
      payload:        { id: 'same-ms', kind: 'user', text: 'exact', createdAt: card.createdAt },
      createdAtMs:    card.createdAt,
    });

    expect(await fx.service.resolveQuestionInChat('thread-1', { decisionId: card.id, answerSummary: 'Option A' }))
      .toMatchObject({ settled: false });
    expect((await fx.readDecision(card.id))?.status).toBe('pending');
  });

  it('refuses synthetic, decision-answer, automated, and deleted user rows', async() => {
    // risk: authorization — synthetic role=user rows must never masquerade as a human chat reply.
    await fx.addConversation('conv-1', 'thread-1');
    const card = makeQuestion();
    await fx.insertDecision(card);
    const after = card.createdAt + 1_000;

    await fx.addMessage({ id: 'thread-1:user_decision-answer:other', conversationId: 'conv-1', createdAtMs: after });
    await fx.addMessage({ id: 'user_decision-answer:other2', conversationId: 'conv-1', createdAtMs: after });
    await fx.addMessage({ id: 'msg-followup', conversationId: 'conv-1', source: 'decision_follow_up', createdAtMs: after });
    await fx.addMessage({ id: 'msg-subconscious', conversationId: 'conv-1', source: 'subconscious', createdAtMs: after });
    await fx.addMessage({ id: 'msg-heartbeat', conversationId: 'conv-1', source: 'heartbeat', createdAtMs: after });
    await fx.addMessage({ id: 'msg-meta-source', conversationId: 'conv-1', meta: { source: 'decision_follow_up' }, createdAtMs: after });
    await fx.addMessage({ id: 'msg-meta-synth', conversationId: 'conv-1', meta: { _synthetic: true }, createdAtMs: after });
    await fx.addMessage({ id: 'msg-payload-meta', conversationId: 'conv-1', payload: { createdAt: after, metadata: { source: 'decision_follow_up', inputSource: 'system' } }, createdAtMs: after });
    await fx.addMessage({ id: 'msg-deleted', conversationId: 'conv-1', deleted: true, createdAtMs: after });
    await fx.addMessage({ id: 'msg-assistant', conversationId: 'conv-1', role: 'assistant', createdAtMs: after });
    await fx.addMessage({ id: 'msg-tool-kind', conversationId: 'conv-1', kind: 'tool', createdAtMs: after });

    const res = await fx.service.resolveQuestionInChat('thread-1', { decisionId: card.id, answerSummary: 'Option B' });
    expect(res.settled).toBe(false);
    expect((await fx.readDecision(card.id))?.status).toBe('pending');
  });

  it('refuses approvals, publish approvals, task cards (question-level and payload-level), cross-thread, and closed cards', async() => {
    // risk: consent & security boundary — approvals, publish approvals, and human-action task cards must always require explicit card action.
    await fx.addConversation('conv-1', 'thread-1');
    const baseTime = 1_700_000_000_000;
    await fx.addMessage({ id: 'human-after', conversationId: 'conv-1', createdAtMs: baseTime + 5_000 });

    const ineligible: Array<{ label: string; record: DecisionRecord; callerThread?: string }> = [
      { label: 'approval', record: makeQuestion({ id: 'c-approval', kind: 'approval', questions: undefined }) },
      { label: 'publish-req', record: makeQuestion({ id: 'c-pub-req', payload: { filesPublishRequestId: 'pub-1' } }) },
      { label: 'publish-batch', record: makeQuestion({ id: 'c-pub-batch', payload: { publishBatch: { authorityId: 'a', items: [] } as any } }) },
      { label: 'question-task', record: makeQuestion({ id: 'c-q-task', questions: [{ question: 'Run command', task: true, command: 'echo hi', options: [{ label: 'Done' }] }] }) },
      { label: 'payload-task', record: makeQuestion({ id: 'c-p-task', payload: { task: true } }) },
      { label: 'cross-thread', record: makeQuestion({ id: 'c-other', conversationId: 'thread-other' }), callerThread: 'thread-1' },
      { label: 'already-answered', record: makeQuestion({ id: 'c-done', status: 'answered', attention: 'answered' }) },
      { label: 'dismissed', record: makeQuestion({ id: 'c-dismissed', status: 'pending', attention: 'dismissed' }) },
      { label: 'asker-ended', record: makeQuestion({ id: 'c-ended', status: 'expired', expiredReason: 'asker_ended' }) },
    ];

    for (const item of ineligible) {
      await fx.insertDecision(item.record);
      const result = await fx.service.resolveQuestionInChat(item.callerThread ?? 'thread-1', {
        decisionId:    item.record.id,
        answerSummary: 'Done',
      });
      expect(result.settled, item.label).toBe(false);
      expect((await fx.readDecision(item.record.id))?.answeredBy, item.label).toBeUndefined();
    }
  });

  it('supports multi-question structured answers and trims/caps answerSummary at 1000 chars', async() => {
    // risk: data accuracy — multi-question cards must align answers per question and bound summary length.
    await fx.addConversation('conv-1', 'thread-1');
    const card = makeQuestion({
      id:        'q-multi',
      questions: [
        { question: 'Env?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
        { question: 'Region?', options: [{ label: 'US' }, { label: 'EU' }] },
      ],
    });
    await fx.insertDecision(card);
    await fx.addMessage({ id: 'h-1', conversationId: 'conv-1', createdAtMs: card.createdAt + 1_000 });

    const longFallback = `  ${ 'x'.repeat(1_200) }  `;
    const res = await fx.service.resolveQuestionInChat('thread-1', {
      decisionId:    card.id,
      answerSummary: longFallback,
      answers:       [{ question: 'Env?', selected: ['Staging'] }],
    });

    expect(res.settled).toBe(true);
    const saved = await fx.readDecision(card.id);
    expect(saved?.answers).toEqual([
      { question: 'Env?', selected: ['Staging'] },
      { question: 'Region?', selected: ['x'.repeat(1_000)] },
    ]);
  });

  it('auto-retires older same-thread plain questions on requestQuestion only when a real human reply arrived after them', async() => {
    // risk: stale needs-you state — moving on to a follow-up question after a human reply must clear the superseded card without touching unanswered/task/approval/other-thread cards.
    await fx.addConversation('conv-1', 'thread-1');
    await fx.addConversation('conv-2', 'thread-2');
    const t0 = Date.now() - 20_000;

    const answeredInChatOld = makeQuestion({ id: 'old-plain', conversationId: 'thread-1', createdAt: t0 });
    const taskOld = makeQuestion({
      id: 'old-task', conversationId: 'thread-1', createdAt: t0,
      questions: [{ question: 'Sign in on Mac', task: true, options: [{ label: 'Done' }] }],
    });
    const payloadTaskOld = makeQuestion({ id: 'old-ptask', conversationId: 'thread-1', createdAt: t0, payload: { task: true } });
    const approvalOld = makeQuestion({ id: 'old-approval', kind: 'approval', conversationId: 'thread-1', createdAt: t0, questions: undefined });
    const otherThreadOld = makeQuestion({ id: 'old-other', conversationId: 'thread-2', createdAt: t0 });
    const newerUnreplied = makeQuestion({ id: 'newer-unreplied', conversationId: 'thread-1', createdAt: t0 + 10_000 });

    for (const r of [answeredInChatOld, taskOld, payloadTaskOld, approvalOld, otherThreadOld, newerUnreplied]) {
      await fx.insertDecision(r);
    }

    // Real human reply arrives at t0 + 5_000 (AFTER t0 cards, BEFORE newerUnreplied at t0 + 10_000).
    await fx.addMessage({ id: 'human-mid', conversationId: 'conv-1', createdAtMs: t0 + 5_000 });
    // Synthetic follow-up arrives at t0 + 12_000 (must NOT retire newerUnreplied).
    await fx.addMessage({ id: 'synth-after', conversationId: 'conv-1', source: 'decision_follow_up', createdAtMs: t0 + 12_000 });

    fx.changed = [];
    const { record: nextCard, reused } = await fx.service.requestQuestion({
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      title:          'Next step?',
      questions:      [{ question: 'Next step?', options: [{ label: 'Deploy' }, { label: 'Wait' }] }],
    });

    expect(reused).toBe(false);
    const retired = await fx.readDecision('old-plain');
    expect(retired).toMatchObject({
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      note:           'Answered in chat before a follow-up question',
      payload:        { answeredInChat: true, autoRetiredByQuestionId: nextCard.id },
    });
    expect(retired?.supersededBy).toBeUndefined();
    expect(await fx.inboxCount()).toBe(0);

    // Broadcasted both retired card and new card.
    expect(fx.changed.map(item => item.id)).toEqual(['old-plain', nextCard.id]);

    // Every protected or unreplied card stayed pending!
    expect((await fx.readDecision('old-task'))?.status).toBe('pending');
    expect((await fx.readDecision('old-ptask'))?.status).toBe('pending');
    expect((await fx.readDecision('old-approval'))?.status).toBe('pending');
    expect((await fx.readDecision('old-other'))?.status).toBe('pending');
    expect((await fx.readDecision('newer-unreplied'))?.status).toBe('pending');

    // Reusing an identical open question must NOT auto-retire other open questions.
    await fx.addMessage({ id: 'human-after-next', conversationId: 'conv-1', createdAtMs: nextCard.createdAt + 1_000 });
    const reusedRes = await fx.service.requestQuestion({
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      title:          'Next step?',
      questions:      [{ question: 'Next step?', options: [{ label: 'Deploy' }, { label: 'Wait' }] }],
    });
    expect(reusedRes.reused).toBe(true);
    expect((await fx.readDecision('newer-unreplied'))?.status).toBe('pending');
  });
});
