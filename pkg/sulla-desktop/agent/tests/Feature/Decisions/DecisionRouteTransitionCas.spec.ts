// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { TestDatabase } from '../../Support/TestDatabase';
import type { DecisionRecord, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';

const postgresSuite = TestDatabase.available() ? describe : describe.skip;
const database = new TestDatabase();

postgresSuite('DecisionRouteTransition CAS with real Postgres', () => {
  let repository: PendingDecisionRepository;

  beforeAll(async() => {
    await database.initialize();
    repository = new PendingDecisionRepository(database as any);
  }, 60_000);

  afterAll(async() => database.dispose());

  it('lets exactly one human, holder, or expired-deadline transition win and retains prior history', async() => {
    // risk: authorization — a concurrent human click, current-parent answer and deadline sweep cannot double-settle one question.
    const id = `decision-cas-${ randomUUID() }`;
    const history: DecisionRouteHistoryEntry[] = [{ threadId: 'previous-thread', agentId: 'previous', action: 'passed', at: 2 }];
    const record: DecisionRecord = {
      id, conversationId: 'asker-thread', channel: 'chat', title: 'Pick one', kind: 'question',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: 9999,
      route: {
        authority: 'any',
        chain: [
          { threadId: 'parent-thread', channel: 'chat', agentId: 'parent', jobId: 'job-1', taskIndex: 0, kind: 'agent' },
          { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' },
        ],
        holderIndex: 0, holderSince: 1, holderDeadline: 100, history,
      },
    };

    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [id, 'decision-cas-test', record.status, JSON.stringify(record)]);

    const outcomes = await Promise.all([
      repository.settleAs(id, 0, { kind: 'human' }, 'answered', { attention: 'answered', answeredBy: { kind: 'human' } }),
      repository.settleAs(id, 0, { kind: 'agent', threadId: 'parent-thread' }, 'answered',
        { attention: 'answered', answeredBy: { kind: 'agent', threadId: 'parent-thread' } }, [
          { threadId: 'parent-thread', agentId: 'parent', action: 'answered', at: 3 },
        ]),
      repository.settleAs(id, 0, { kind: 'system', threadId: 'expiry-sweeper' }, 'expired', { attention: 'dismissed' }, [
        { threadId: 'parent-thread', agentId: 'parent', action: 'timeout', at: 4 },
      ]),
    ]);

    const [stored] = await database.query<{ record: DecisionRecord }>('SELECT record FROM human_decisions WHERE id=$1', [id]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(stored.record.route?.history[0]).toEqual(history[0]);
    expect(stored.record.route?.history.length).toBe(outcomes[0] ? 1 : 2);
  });

  it.each([false, true])('posts one inbound answer across competing settlements (task card: %s)', async(taskCard) => {
    // risk: duplicate agent input — isolated requests contend on the real decision row, not on a process-local flag.
    const id = `decision-follow-up-${ randomUUID() }`;
    const record: DecisionRecord = {
      id, conversationId: 'original-asker', cardConversationId: 'visible-parent', channel: 'chat', title: 'Pick one',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: 2,
      payload: { answerRoute: 'inbox' },
      questions: [{ question: 'Pick one', ...(taskCard ? { task: true } : {}), options: [{ label: 'A' }, { label: 'B' }] }],
    };
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [id, 'decision-cas-test', record.status, JSON.stringify(record)]);
    const emitted: { channel: string; type: string; data: Record<string, unknown> }[] = [];
    const bus = { send: async(channel: string, message: { type: string; data: Record<string, unknown> }) => {
      emitted.push({ channel, ...message });
      return true;
    } };
    const chats = { find: async(conversationId: string) => ({ id: conversationId }) };
    const chat = new LateDecisionAnswerHandler(repository, chats, bus);
    const decide = new LateDecisionAnswerHandler(new PendingDecisionRepository(database as any), chats, bus);
    const response = { id, conversationId: record.conversationId, action: 'answered' as const,
      answers: [{ question: 'Pick one', selected: ['B'] }] };

    await Promise.all([chat.handle(record, response), decide.handle(record, response)]);

    expect(emitted).toEqual([expect.objectContaining({ channel: 'chat', type: 'inject_message',
      data: expect.objectContaining({ threadId: 'original-asker', content: expect.stringContaining('Answer: B') }) })]);
    await expect(repository.findById(id)).resolves.toMatchObject({ status: 'answered', answerDelivery: 'delivered', settledAt: expect.any(Number) });
    await expect(database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ id }`])).resolves.toEqual([]);
    // Legacy recovery can leave the transaction unsure whether the graph accepted its input.
    // A stale caller with the original pending snapshot must not take a new delivery claim.
    await database.query(`UPDATE human_decisions SET record=record || '{"attention":"active","answerDelivery":"interrupted"}'::jsonb WHERE id=$1`, [id]);
    await expect(decide.handle(record, response)).resolves.toMatchObject({ settled: false });
    expect(emitted).toHaveLength(1);
  });

  it('rejects agent answers to human-only questions and every agent approval action', async() => {
    // risk: authorization — even a future caller that bypasses DecisionAuthorityPolicy cannot answer human-only questions or deny/pass/approve approvals.
    const questionId = `decision-human-only-${ randomUUID() }`;
    const approvalId = `decision-agent-grant-${ randomUUID() }`;
    const route = (authority: 'human' | 'any') => ({
      authority,
      chain: [
        { threadId: 'parent-thread', channel: 'chat', agentId: 'parent', jobId: 'parent-job', taskIndex: 0, kind: 'agent' as const },
        { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' as const },
      ],
      holderIndex: 0, holderSince: Date.now(), history: [],
    });
    const makeRecord = (id: string, kind: 'question' | 'approval', authority: 'human' | 'any'): DecisionRecord => ({
      id, conversationId: 'asker-thread', channel: 'chat', title: 'Pick one', kind,
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      route: route(authority),
    });
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb), ($5, $2, $3, $6::jsonb)',
      [questionId, 'decision-cas-test', 'pending', JSON.stringify(makeRecord(questionId, 'question', 'human')),
        approvalId, JSON.stringify(makeRecord(approvalId, 'approval', 'human'))]);

    await expect(repository.settleAs(questionId, 0, { kind: 'agent', threadId: 'parent-thread' }, 'answered', { status: 'answered', attention: 'answered' } as any)).resolves.toBe(false);
    await expect(repository.settleAs(approvalId, 0, { kind: 'agent', threadId: 'parent-thread' }, 'denied', { status: 'denied' } as any)).resolves.toBe(false);
    await expect(repository.settleAs(approvalId, 0, { kind: 'agent', threadId: 'parent-thread' }, 'approved', { status: 'approved' } as any)).resolves.toBe(false);
    await expect(repository.advanceHolder(questionId, 0, { kind: 'agent', threadId: 'parent-thread' }, { holderIndex: 1 }, {
      threadId: 'parent-thread', agentId: 'parent', action: 'passed', at: Date.now(),
    })).resolves.toBe(false);
    await expect(repository.advanceHolder(approvalId, 0, { kind: 'agent', threadId: 'parent-thread' }, { holderIndex: 1 }, {
      threadId: 'parent-thread', agentId: 'parent', action: 'passed', at: Date.now(),
    })).resolves.toBe(false);
  });

  it('rejects agent answers through both late-delivery SQL paths when a legacy question has no route', async() => {
    // risk: authorization — an agent cannot answer a legacy or human-only question by bypassing the service through durable delivery.
    const chatId = `decision-late-chat-${ randomUUID() }`;
    const jobId = `decision-late-job-${ randomUUID() }`;
    const makeLegacyRecord = (id: string, conversationId: string): DecisionRecord => ({
      id, conversationId, channel: 'chat', title: 'Pick one', kind: 'question', status: 'expired', attention: 'active',
      createdAt: 1, expiresAt: 2, payload: { answerRoute: 'inbox' },
      questions: [{ question: 'Color?', options: [{ label: 'Blue' }] }],
      answeredBy: { kind: 'agent', threadId: 'parent-thread', agentId: 'parent' },
    });
    const chatRecord = makeLegacyRecord(chatId, 'late-chat-thread');
    const jobRecord = makeLegacyRecord(jobId, 'late-job-thread');
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb), ($5, $2, $3, $6::jsonb)',
      [chatId, 'decision-late-test', 'expired', JSON.stringify(chatRecord), jobId, JSON.stringify(jobRecord)]);
    await database.query('INSERT INTO conversation_history (id, thread_id, agent_id, type) VALUES ($1, $2, $3, $4)',
      [`history-${ chatId }`, chatRecord.conversationId, 'requester-agent', 'chat']);

    const answers = [{ question: 'Color?', selected: ['Blue'] }];
    await expect(repository.queueLateAnswer(chatRecord, answers, 'Parent answer')).resolves.toBeUndefined();
    await expect(repository.recordQuestionAnswer(jobRecord, answers)).resolves.toBeUndefined();
    const stored = await database.query<{ id: string; record: DecisionRecord }>(
      'SELECT id, record FROM human_decisions WHERE id IN ($1, $2) ORDER BY id', [chatId, jobId]);
    expect(stored).toHaveLength(2);
    expect(stored.every(row => row.record.attention === 'active' && row.record.answeredBy?.kind === 'agent')).toBe(true);
  });
});
