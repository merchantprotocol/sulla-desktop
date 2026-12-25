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
import type { DecisionRecord } from '@pkg/shared/decisions';

class QuestionChatSyncFixture {
  private database?: PGlite;
  pendingDecisions!: PendingDecisionRepository;
  chatSyncRepo!: QuestionChatSyncRepository;
  cardWriter = { deliver: vi.fn(async() => true), replay: vi.fn(async() => []) };
  service!: DecisionService;
  changed: DecisionRecord[] = [];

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
        thread_state JSONB,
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
    this.cardWriter.deliver.mockClear();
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
    this.service = new DecisionService(undefined, {
      decisions:            decisions as any,
      pendingDecisions:     this.pendingDecisions,
      questionChatSyncRepo: this.chatSyncRepo,
      routeResolver:        { resolve: vi.fn(async() => []) } as any,
      cardTargets:          { resolve: vi.fn(async(record: DecisionRecord) => ({ threadId: record.conversationId, channel: record.channel })) } as any,
      cardWriter:           this.cardWriter as any,
      cardBackfillStore:    { listOpenWithoutCard: async() => [], upsert: async() => true } as any,
      escalation:           { start: vi.fn(async() => undefined), reconcile: vi.fn(async() => undefined) } as any,
    });
    this.service.subscribe(record => this.changed.push(record));
  }

  async addAgentJobTask(jobId: string, taskIndex: number, threadId: string): Promise<void> {
    await this.database!.query(
      'INSERT INTO agent_job_tasks (job_id, task_index, thread_id) VALUES ($1, $2, $3)',
      [jobId, taskIndex, threadId],
    );
  }

  async addConversation(id: string, threadId: string, opts: { deleted?: boolean; backendThreadId?: string } = {}): Promise<void> {
    const threadState = opts.backendThreadId
      ? JSON.stringify({ thread: { id: threadId, backendThreadId: opts.backendThreadId } })
      : null;
    await this.database!.query(
      'INSERT INTO conversation_history (id, thread_id, deleted_at, thread_state) VALUES ($1, $2, $3, $4::jsonb)',
      [id, threadId, opts.deleted ? new Date() : null, threadState],
    );
  }

  /** Inserts a realistic renderer-persisted human reply (ConversationThreadStore.threadStateToRows shape). */
  async addHumanReply(conversationId: string, sendId: string, text: string, createdAtMs: number): Promise<void> {
    await this.addMessage({
      id:             `${ conversationId }:user_${ sendId }`,
      conversationId,
      role:           'user',
      content:        text,
      kind:           'user',
      source:         null,
      meta:           {},
      payload:        { id: `user_${ sendId }`, kind: 'user', text, createdAt: createdAtMs },
      createdAtMs,
    });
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
    payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question' },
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

  it('settles an open plain ask_user_question card (and legacy pre-upgrade card) after a real human chat reply without duplicate inbox or transcript rows', async() => {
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
    const legacyCard = makeQuestion({
      id:      'q-legacy',
      payload: { answerRoute: 'inbox' },
    });
    await fx.insertDecision(card);
    await fx.insertDecision(legacyCard);
    await fx.addHumanReply('conv-header-1', 'send-1', 'Option B please', card.createdAt + 500);

    const beforeMsgCount = await fx.messageCount();
    const res = await fx.service.resolveQuestionInChat('thread-1', {
      decisionId:    card.id,
      answerSummary: 'Option B',
    });
    const legacyRes = await fx.service.resolveQuestionInChat('thread-1', {
      decisionId:    legacyCard.id,
      answerSummary: 'Option A',
    });

    expect(res.settled).toBe(true);
    expect(legacyRes.settled).toBe(true);
    const saved = await fx.readDecision(card.id);
    expect(saved).toMatchObject({
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      answers:        [{ question: 'Which option?', selected: ['Option B'] }],
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question', answeredInChat: true },
    });
    expect(saved?.settledAt).toBeTypeOf('number');
    expect(saved?.route?.history).toHaveLength(1);
    expect(saved?.route?.history[0]).toMatchObject({ threadId: 'thread-1', agentId: 'human', action: 'answered' });
    expect((await fx.readDecision(legacyCard.id))?.status).toBe('answered');
    expect(await fx.inboxCount()).toBe(0);
    expect(await fx.messageCount()).toBe(beforeMsgCount);
    expect(fx.changed.some(item => item.id === card.id && item.status === 'answered')).toBe(true);
  });

  it('matches human replies via created_at when payload.createdAt is absent', async() => {
    // risk: backward compatibility — user rows without payload.createdAt must fall back to created_at.
    await fx.addConversation('thread-ts', 'thread-ts');
    const card = makeQuestion({ id: 'q-ts', conversationId: 'thread-ts' });
    await fx.insertDecision(card);
    await fx.addMessage({
      id:             'thread-ts:user_send-no-payload',
      conversationId: 'thread-ts',
      kind:           null,
      payload:        null,
      createdAtMs:    card.createdAt + 2_000,
    });

    const outcome = await fx.service.resolveQuestionInChat('thread-ts', {
      decisionId:    card.id,
      answerSummary: 'Option B',
    });

    expect(outcome.settled).toBe(true);
    expect((await fx.readDecision(card.id))?.answers).toEqual([{ question: 'Which option?', selected: ['Option B'] }]);
  });

  it('refuses resolution before a real human reply arrives or when only earlier messages exist', async() => {
    // risk: consent — an agent must never unilaterally close a question before the human speaks after the card was created.
    await fx.addConversation('conv-1', 'thread-1');
    const card = makeQuestion();
    await fx.insertDecision(card);

    expect(await fx.service.resolveQuestionInChat('thread-1', { decisionId: card.id, answerSummary: 'Option A' }))
      .toMatchObject({ settled: false });

    // Human message BEFORE or AT exact card.createdAt must not satisfy the guard.
    await fx.addHumanReply('conv-1', 'before', 'earlier', card.createdAt - 1);
    await fx.addHumanReply('conv-1', 'same-ms', 'exact', card.createdAt);

    expect(await fx.service.resolveQuestionInChat('thread-1', { decisionId: card.id, answerSummary: 'Option A' }))
      .toMatchObject({ settled: false });
    expect((await fx.readDecision(card.id))?.status).toBe('pending');
  });

  it('refuses decision-answer, decision-follow-up, deleted, assistant, and non-user rows', async() => {
    // risk: authorization — synthetic role=user rows written by decision delivery must never masquerade as a human chat reply.
    await fx.addConversation('conv-1', 'thread-1');
    const card = makeQuestion();
    await fx.insertDecision(card);
    const after = card.createdAt + 1_000;

    // DecisionAnswerRepository synthetic user rows
    await fx.addMessage({
      id:             'conv-1:user_decision-answer:other-q',
      conversationId: 'conv-1',
      payload:        { id: 'user_decision-answer:other-q', kind: 'user', text: 'Answer: A', createdAt: after },
      createdAtMs:    after,
    });
    await fx.addMessage({
      id:             'user_decision-answer:other-q2',
      conversationId: 'conv-1',
      createdAtMs:    after,
    });
    // MessageDispatcher decision_follow_up synthetic rows
    await fx.addMessage({
      id:             'conv-1:ws_user_message_1_decision-follow-up:other-q',
      conversationId: 'conv-1',
      payload:        { id: 'ws_user_message_1_decision-follow-up:other-q', kind: 'user', text: 'Answer: A', createdAt: after },
      createdAtMs:    after,
    });
    await fx.addMessage({
      id:             'conv-1:custom-row-id',
      conversationId: 'conv-1',
      payload:        { id: 'decision-follow-up:other-q', kind: 'user', text: 'Answer: A', createdAt: after },
      createdAtMs:    after,
    });
    await fx.addMessage({ id: 'conv-1:user_deleted', conversationId: 'conv-1', deleted: true, createdAtMs: after });
    await fx.addMessage({ id: 'conv-1:assistant_1', conversationId: 'conv-1', role: 'assistant', createdAtMs: after });
    await fx.addMessage({ id: 'conv-1:tool_1', conversationId: 'conv-1', kind: 'tool', createdAtMs: after });

    const res = await fx.service.resolveQuestionInChat('thread-1', { decisionId: card.id, answerSummary: 'Option B' });
    expect(res.settled).toBe(false);
    expect((await fx.readDecision(card.id))?.status).toBe('pending');
  });

  it('enforces the positive allow-list and closed-state predicates across both Mechanism 1 and Mechanism 2', async() => {
    // risk: security boundary — workflow inputs, org contact trust prompts, inline browser hand-backs, unknown producers, approvals, tasks, and closed cards must never be settled by chat sync.
    await fx.addConversation('conv-1', 'thread-1');
    const baseTime = Date.now() - 20_000;
    await fx.addHumanReply('conv-1', 'after', 'Go ahead with Option B', baseTime + 5_000);

    // Waiter-backed OrgContactRequestDecisionPrompter card (created via request(), no answerRoute='inbox').
    let contactSettled = false;
    const contactReq = await fx.service.request({
      kind:           'question',
      title:          'First contact from Alice',
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      questions:      [{ question: 'Allow Alice?', options: [{ label: 'Allow always' }, { label: 'Block' }] }],
    }, 60_000);
    void contactReq.result.then(() => { contactSettled = true });

    const ineligible: Array<{ label: string; record: DecisionRecord; callerThread?: string }> = [
      { label: 'approval', record: makeQuestion({ id: 'c-approval', kind: 'approval', createdAt: baseTime, questions: undefined }) },
      { label: 'publish-req', record: makeQuestion({ id: 'c-pub-req', createdAt: baseTime, payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', filesPublishRequestId: 'pub-1' } }) },
      { label: 'publish-batch', record: makeQuestion({ id: 'c-pub-batch', createdAt: baseTime, payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', publishBatch: { authorityId: 'a', items: [] } as any } }) },
      { label: 'question-task', record: makeQuestion({ id: 'c-q-task', createdAt: baseTime, questions: [{ question: 'Run command', task: true, command: 'echo hi', options: [{ label: 'Done' }] }] }) },
      { label: 'payload-task', record: makeQuestion({ id: 'c-p-task', createdAt: baseTime, payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', task: true } }) },
      {
        label:  'workflow-human-input',
        record: makeQuestion({
          id:        'c-workflow',
          createdAt: baseTime,
          questions: [{ question: 'Which staging URL?', freeText: true, options: [] }],
          payload:   { answerRoute: 'inbox', workflowHumanInput: 'user-input', workflowNodeId: 'n1', workflowExecutionId: 'exec-1' },
        }),
      },
      {
        label:  'inline-browser-session',
        record: makeQuestion({
          id:        'c-browser',
          createdAt: baseTime,
          payload:   { answerRoute: 'inbox', inlineBrowserSessionId: 'sess-1', inlineBrowserReason: '2FA required' },
        }),
      },
      {
        label:  'unknown-future-producer',
        record: makeQuestion({
          id:        'c-future',
          createdAt: baseTime,
          payload:   { answerRoute: 'inbox', someOtherFeatureId: 'feat-1' },
        }),
      },
      { label: 'missing-inbox-route', record: makeQuestion({ id: 'c-no-inbox', createdAt: baseTime, payload: {} }) },
      { label: 'cross-thread', record: makeQuestion({ id: 'c-other', conversationId: 'thread-other', createdAt: baseTime }), callerThread: 'thread-1' },
      { label: 'already-answered', record: makeQuestion({ id: 'c-done', createdAt: baseTime, status: 'answered', attention: 'answered' }) },
      { label: 'dismissed', record: makeQuestion({ id: 'c-dismissed', createdAt: baseTime, status: 'pending', attention: 'dismissed' }) },
      { label: 'asker-ended', record: makeQuestion({ id: 'c-ended', createdAt: baseTime, status: 'expired', expiredReason: 'asker_ended' }) },
      { label: 'supersededBy', record: makeQuestion({ id: 'c-superseded', createdAt: baseTime, supersededBy: 'q-newer' }) },
      { label: 'late-answer-delivered', record: makeQuestion({ id: 'c-late-delivered', createdAt: baseTime, payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', lateAnswerDelivered: 'true' } }) },
      { label: 'delegated-asker-job-id', record: makeQuestion({ id: 'c-asker-job', createdAt: baseTime, payload: { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'job-1', askerTaskIndex: '0' } }) },
      { label: 'legacy-delegated-asker-job-id', record: makeQuestion({ id: 'c-legacy-asker-job', createdAt: baseTime, payload: { answerRoute: 'inbox', askerJobId: 'job-1', askerTaskIndex: '0' } }) },
      { label: 'requested-by-job-id', record: makeQuestion({ id: 'c-req-by-job', createdAt: baseTime, requestedBy: { agentId: 'worker', jobId: 'job-2', taskIndex: 0 } }) },
      {
        label:  'agent-routed-chain',
        record: makeQuestion({
          id:        'c-agent-route',
          createdAt: baseTime,
          route:     {
            authority:   'any',
            chain:       [
              { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'orchestrator', kind: 'agent' },
              { threadId: 'thread-1', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
            ],
            holderIndex: 0,
            holderSince: baseTime,
            history:     [],
          },
        }),
      },
    ];

    for (const item of ineligible) {
      await fx.insertDecision(item.record);
    }

    // Mechanism 1 must refuse every ineligible record AND the waiter-backed org contact card.
    const contactRes = await fx.service.resolveQuestionInChat('thread-1', {
      decisionId:    contactReq.record.id,
      answerSummary: 'Allow always',
    });
    expect(contactRes.settled).toBe(false);
    expect(contactSettled).toBe(false);

    for (const item of ineligible) {
      const result = await fx.service.resolveQuestionInChat(item.callerThread ?? 'thread-1', {
        decisionId:    item.record.id,
        answerSummary: 'Done',
      });
      expect(result.settled, `M1 ${ item.label }`).toBe(false);
      expect((await fx.readDecision(item.record.id))?.answeredBy, `M1 ${ item.label }`).toBeUndefined();
    }

    // Mechanism 2 (follow-up requestQuestion) must ALSO leave every ineligible record untouched!
    await fx.service.requestQuestion({
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      title:          'Follow-up?',
      questions:      [{ question: 'Follow-up?', options: [{ label: 'Yes' }] }],
      payload:        { askedVia: 'ask_user_question' },
    });

    expect((await fx.readDecision(contactReq.record.id))?.status).toBe('pending');
    expect(contactSettled).toBe(false);
    for (const item of ineligible) {
      expect((await fx.readDecision(item.record.id))?.answeredBy, `M2 ${ item.label }`).toBeUndefined();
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
    await fx.addHumanReply('conv-1', 'h-1', 'Staging in US', card.createdAt + 1_000);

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

  it('auto-retires a single unambiguous older plain question on requestQuestion with honest copy, without touching protected cards or reusing', async() => {
    // risk: stale needs-you state — moving on to a follow-up question after a human reply must clear the single superseded plain card without fabricating a choice.
    await fx.addConversation('conv-1', 'thread-1');
    await fx.addConversation('conv-2', 'thread-2');
    const t0 = Date.now() - 20_000;

    const singleOpenPlain = makeQuestion({ id: 'old-plain', conversationId: 'thread-1', createdAt: t0 });
    const taskOld = makeQuestion({
      id: 'old-task', conversationId: 'thread-1', createdAt: t0,
      questions: [{ question: 'Sign in on Mac', task: true, options: [{ label: 'Done' }] }],
    });
    const approvalOld = makeQuestion({ id: 'old-approval', kind: 'approval', conversationId: 'thread-1', createdAt: t0, questions: undefined });
    const otherThreadOld = makeQuestion({ id: 'old-other', conversationId: 'thread-2', createdAt: t0 });

    for (const r of [singleOpenPlain, taskOld, approvalOld, otherThreadOld]) {
      await fx.insertDecision(r);
    }

    await fx.addHumanReply('conv-1', 'mid', 'Go with Option B', t0 + 5_000);

    fx.changed = [];
    const { record: nextCard, reused } = await fx.service.requestQuestion({
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      title:          'Next step?',
      questions:      [{ question: 'Next step?', options: [{ label: 'Deploy' }, { label: 'Wait' }] }],
      payload:        { askedVia: 'ask_user_question' },
    });

    expect(reused).toBe(false);
    const retired = await fx.readDecision('old-plain');
    expect(retired).toMatchObject({
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      answers:        [{ question: 'Which option?', selected: ['Closed after a chat reply'] }],
      note:           'Closed after a chat reply before a follow-up question',
      payload:        { answeredInChat: true, autoRetiredByQuestionId: nextCard.id },
    });
    expect(retired?.supersededBy).toBeUndefined();
    expect(await fx.inboxCount()).toBe(0);
    expect(fx.changed.map(item => item.id)).toEqual(['old-plain', nextCard.id]);

    expect((await fx.readDecision('old-task'))?.status).toBe('pending');
    expect((await fx.readDecision('old-approval'))?.status).toBe('pending');
    expect((await fx.readDecision('old-other'))?.status).toBe('pending');

    // Reusing an identical open question must NOT auto-retire other open questions.
    await fx.addHumanReply('conv-1', 'after-next', 'Deploy', nextCard.createdAt + 1_000);
    const reusedRes = await fx.service.requestQuestion({
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      title:          'Next step?',
      questions:      [{ question: 'Next step?', options: [{ label: 'Deploy' }, { label: 'Wait' }] }],
      payload:        { askedVia: 'ask_user_question' },
    });
    expect(reusedRes.reused).toBe(true);
    expect((await fx.readDecision(nextCard.id))?.status).toBe('pending');
  });

  it('does NOT auto-retire when 2 or more open eligible plain questions exist simultaneously', async() => {
    // risk: silent data loss — auto-retire must leave multiple open sibling questions for explicit resolveAnsweredInChat.
    await fx.addConversation('conv-1', 'thread-1');
    const t0 = Date.now() - 20_000;

    await fx.insertDecision(makeQuestion({ id: 'sibling-1', conversationId: 'thread-1', createdAt: t0 }));
    await fx.insertDecision(makeQuestion({ id: 'sibling-2', conversationId: 'thread-1', createdAt: t0 + 1_000, title: 'Second open?' }));
    await fx.addHumanReply('conv-1', 'reply-both', 'Answer for sibling 1 only', t0 + 5_000);

    await fx.service.requestQuestion({
      conversationId: 'thread-1',
      channel:        'sulla-desktop',
      title:          'Third question?',
      questions:      [{ question: 'Third question?', options: [{ label: 'Continue' }] }],
      payload:        { askedVia: 'ask_user_question' },
    });

    expect((await fx.readDecision('sibling-1'))?.status).toBe('pending');
    expect((await fx.readDecision('sibling-2'))?.status).toBe('pending');
  });

  it('keeps requestQuestion succeeding, broadcasting, and delivering the card even if retireSuperseded fails', async() => {
    // risk: availability — a failure in best-effort auto-retire must never break saving or delivering the new question.
    await fx.addConversation('conv-1', 'thread-1');
    const t0 = Date.now() - 20_000;
    await fx.insertDecision(makeQuestion({ id: 'old-plain', conversationId: 'thread-1', createdAt: t0 }));

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const replySpy = vi.spyOn(fx.chatSyncRepo, 'hasHumanReplyAfter').mockRejectedValueOnce(new Error('transient db glitch'));

    try {
      fx.changed = [];
      fx.cardWriter.deliver.mockClear();

      const { record, reused } = await fx.service.requestQuestion({
        conversationId: 'thread-1',
        channel:        'sulla-desktop',
        title:          'Still saved?',
        questions:      [{ question: 'Still saved?', options: [{ label: 'Yes' }] }],
        payload:        { askedVia: 'ask_user_question' },
      });

      expect(reused).toBe(false);
      expect((await fx.readDecision(record.id))?.status).toBe('pending');
      expect(fx.changed.some(item => item.id === record.id)).toBe(true);
      expect(fx.cardWriter.deliver).toHaveBeenCalledOnce();
      expect((await fx.readDecision('old-plain'))?.status).toBe('pending');
    } finally {
      replySpy.mockRestore();
      warn.mockRestore();
    }
  });

  it('refuses delegated worker questions and hydrated orchestrator/brief user rows across both Mechanism 1 and Mechanism 2', async() => {
    // risk: authority bypass — delegated agent-job hydration writes task briefs and orchestrator messages as role='user'; delegated threads/questions must never settle as answered in chat.
    const delegatedThread = 'worker-thread-1';
    await fx.addConversation(delegatedThread, delegatedThread);
    await fx.addAgentJobTask('job-delegated-1', 0, delegatedThread);

    const t0 = Date.now() - 20_000;
    const delegatedCard = makeQuestion({
      id:             'q-delegated-full',
      conversationId: delegatedThread,
      createdAt:      t0,
      requestedBy:    { agentId: 'quick-fixer', jobId: 'job-delegated-1', taskIndex: 0 },
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'job-delegated-1', askerTaskIndex: '0' },
      route:          {
        authority:   'any',
        chain:       [
          { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'coding-manager', jobId: 'job-delegated-1', taskIndex: 0, kind: 'agent' },
          { threadId: 'root-human-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
        ],
        holderIndex: 0,
        holderSince: t0,
        history:     [],
      },
    });
    // Also seed a bare card in the same delegated thread without route/askerJobId to verify DB-level agent_job_tasks defense-in-depth.
    const bareInDelegatedThread = makeQuestion({
      id:             'q-delegated-thread-only',
      conversationId: delegatedThread,
      createdAt:      t0 + 100,
    });
    await fx.insertDecision(delegatedCard);
    await fx.insertDecision(bareInDelegatedThread);

    // Hydrated orchestrator / task brief row persisted as ordinary role='user', kind='user' by PersonaAdapter.acknowledgeAndHydrateAgentTab.
    await fx.addMessage({
      id:             'agent-tab-snapshot-contract-1-0',
      conversationId: delegatedThread,
      role:           'user',
      content:        '[Message from orchestrator] Proceed with R2 fixes.',
      kind:           'user',
      payload:        { id: 'agent-tab-snapshot-contract-1-0', kind: 'user', createdAt: t0 + 5_000 },
      createdAtMs:    t0 + 5_000,
    });

    // Defense-in-depth: hasHumanReplyAfter itself returns false on delegated agent-job threads.
    expect(await fx.chatSyncRepo.hasHumanReplyAfter(delegatedThread, t0)).toBe(false);

    // Mechanism 1 must refuse both the routed delegated card and the bare card in the delegated thread.
    const m1Delegated = await fx.service.resolveQuestionInChat(delegatedThread, {
      decisionId:    delegatedCard.id,
      answerSummary: 'Proceed',
    });
    expect(m1Delegated.settled).toBe(false);
    expect(m1Delegated.reason).toContain('Delegated agent questions');

    const m1Bare = await fx.service.resolveQuestionInChat(delegatedThread, {
      decisionId:    bareInDelegatedThread.id,
      answerSummary: 'Proceed',
    });
    expect(m1Bare.settled).toBe(false);

    // Repository settleQuestionInChat must also refuse directly.
    const directSettle = await fx.chatSyncRepo.settleQuestionInChat({
      id:             bareInDelegatedThread.id,
      conversationId: delegatedThread,
      answers:        [{ question: 'Which option?', selected: ['Option A'] }],
      settledAt:      Date.now(),
      payloadPatch:   { answeredInChat: true },
    });
    expect(directSettle).toBeUndefined();

    // Repository findOpenPlainQuestionsBefore must exclude delegated cards and delegated threads.
    expect(await fx.chatSyncRepo.findOpenPlainQuestionsBefore(delegatedThread, Date.now(), 'q-new')).toEqual([]);

    // Mechanism 2 (follow-up requestQuestion in the delegated thread) must leave both cards open.
    await fx.service.requestQuestion({
      conversationId: delegatedThread,
      channel:        'sulla-desktop',
      title:          'Follow-up worker question?',
      questions:      [{ question: 'Follow-up worker question?', options: [{ label: 'Yes' }] }],
      payload:        { askedVia: 'ask_user_question' },
    });

    expect((await fx.readDecision(delegatedCard.id))?.status).toBe('pending');
    expect((await fx.readDecision(delegatedCard.id))?.answeredBy).toBeUndefined();
    expect((await fx.readDecision(bareInDelegatedThread.id))?.status).toBe('pending');
    expect((await fx.readDecision(bareInDelegatedThread.id))?.answeredBy).toBeUndefined();
  });

  it('finds human replies via backendThreadId and dismisses outdated plain and task cards as obsolete_in_chat', async() => {
    // risk: stale For You pileup — AI awareness must be able to expire outdated plain and task cards after a real reply (including tab_* rows), while refusing un-replied, approval, publish, and delegated cards.
    const backendThreadId = 'thread_backend_outdated';
    await fx.addConversation(backendThreadId, backendThreadId);
    await fx.addConversation('tab_ui_outdated', 't_ui_outdated', { backendThreadId });
    const t0 = Date.now() - 30_000;

    await fx.insertDecision(makeQuestion({ id: 'q-plain-outdated', conversationId: backendThreadId, createdAt: t0 }));
    await fx.insertDecision(makeQuestion({
      id:             'q-task-outdated',
      conversationId: backendThreadId,
      createdAt:      t0,
      questions:      [{ question: 'Reload extension', task: true, options: [{ label: 'Done' }] }],
    }));
    await fx.insertDecision(makeQuestion({ id: 'q-no-reply-yet', conversationId: backendThreadId, createdAt: t0 + 20_000 }));
    await fx.insertDecision(makeQuestion({ id: 'a-approval', kind: 'approval', conversationId: backendThreadId, createdAt: t0, questions: undefined }));
    await fx.insertDecision(makeQuestion({
      id:             'q-delegated',
      conversationId: backendThreadId,
      createdAt:      t0,
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question', askerJobId: 'job-9' },
    }));
    await fx.addHumanReply('tab_ui_outdated', 'moved-on', 'Actually skip that and ship Track B', t0 + 5_000);

    // Refuses before human reply.
    expect((await fx.service.dismissOutdatedQuestionInChat(backendThreadId, {
      decisionId: 'q-no-reply-yet',
      reason:     'Too early',
    })).settled).toBe(false);

    // Refuses approvals and delegated questions.
    expect((await fx.service.dismissOutdatedQuestionInChat(backendThreadId, { decisionId: 'a-approval' })).settled).toBe(false);
    expect((await fx.service.dismissOutdatedQuestionInChat(backendThreadId, { decisionId: 'q-delegated' })).settled).toBe(false);

    // Dismisses both plain and task cards after human reply on linked tab_* row.
    const plainRes = await fx.service.dismissOutdatedQuestionInChat(backendThreadId, {
      decisionId: 'q-plain-outdated',
      reason:     'User moved on to Track B',
    });
    const taskRes = await fx.service.dismissOutdatedQuestionInChat(backendThreadId, {
      decisionId: 'q-task-outdated',
      reason:     'Superseded by newer build',
    });

    expect(plainRes.settled).toBe(true);
    expect(taskRes.settled).toBe(true);
    const savedPlain = await fx.readDecision('q-plain-outdated');
    const savedTask = await fx.readDecision('q-task-outdated');
    expect(savedPlain).toMatchObject({ status: 'expired', expiredReason: 'obsolete_in_chat', note: 'User moved on to Track B' });
    expect(savedPlain?.attention).toBeUndefined();
    expect(savedTask).toMatchObject({ status: 'expired', expiredReason: 'obsolete_in_chat', note: 'Superseded by newer build' });
    expect(savedTask?.attention).toBeUndefined();
  });
});
