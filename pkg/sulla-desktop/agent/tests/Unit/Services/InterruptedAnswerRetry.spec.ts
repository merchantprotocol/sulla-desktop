// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DecisionService } from '../../../services/DecisionService';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';

import type { DecisionRecord } from '@pkg/shared/decisions';

/**
 * An expired any-authority question still held by an agent is answered by the human through
 * answerAsHuman, which persists status=answered before the durable delivery. If that delivery is
 * later recovered as interrupted (attention=active, answerDelivery=interrupted, status still
 * answered), the human must be able to retry exactly once: the shared predicate offers it, the
 * service accepts it, and the repository CAS admits a single re-queue.
 */
const question = { question: 'Which region?', options: [{ label: 'us-east' }, { label: 'eu-west' }] };

function interruptedRow(): DecisionRecord {
  return {
    id: 'interrupted-1', conversationId: 'asker-chat', channel: 'sulla-desktop', title: 'Which region?', kind: 'question',
    status: 'answered', attention: 'active', answerDelivery: 'interrupted', createdAt: 1, expiresAt: 2,
    answeredBy: { kind: 'human' }, settledAt: 3, answers: [{ question: question.question, selected: ['us-east'] }],
    questions: [question], payload: { answerRoute: 'inbox' },
    route: { authority: 'any', holderIndex: 0, holderSince: 1, history: [
      { threadId: 'root-thread', agentId: 'human', action: 'answered', at: 3 },
    ], chain: [
      { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', kind: 'agent' },
      { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
    ] },
  };
}

/** Mirrors queueLateAnswer's interrupted-retry CAS: only an active, interrupted answered row is re-queued. */
class InterruptedRowStore {
  row = interruptedRow();
  readonly queueLateAnswer = vi.fn(async(record: DecisionRecord, answers: DecisionRecord['answers'], _body: string) => {
    const current = this.row;
    if (current.id !== record.id || current.status !== 'answered' || current.attention !== 'active' ||
      current.answerDelivery !== 'interrupted' || record.answeredBy?.kind !== 'human') return undefined;
    this.row = { ...current, attention: 'answered', answerDelivery: 'queued', answers, answeredBy: record.answeredBy, settledAt: record.settledAt, route: record.route };
    return this.row;
  });

  readonly pending = {
    findById: vi.fn(async(id: string) => id === this.row.id ? structuredClone(this.row) : undefined),
    settleAs: vi.fn(async() => false),
    queueLateAnswer: this.queueLateAnswer,
    markJobAnswerDelivered: vi.fn(async() => true),
  };

  readonly service = new DecisionService(
    new LateDecisionAnswerHandler(this.pending as any, { find: async(id: string) => ({ id }) }, { send: async() => true }),
    { pendingDecisions: this.pending as any, decisions: {} as any, cardWriter: { deliver: async() => true, replay: async() => [] } as any },
  );
}

describe('retrying an answered question whose delivery was interrupted', () => {
  it('offers the retry in the shared predicate and withdraws it once re-queued', () => {
    // risk: user communication — Decide and chat must offer exactly the state the main process accepts.
    const predicate = new DecisionActionability({ now: () => 10 });
    expect(predicate.acceptsLateAnswer(interruptedRow())).toBe(true);
    expect(predicate.acceptsHumanAnswer(interruptedRow())).toBe(true);
    expect(predicate.acceptsLateAnswer({ ...interruptedRow(), attention: 'answered', answerDelivery: 'queued' })).toBe(false);
    expect(predicate.acceptsLateAnswer({ ...interruptedRow(), answerDelivery: 'delivered' })).toBe(false);
    expect(predicate.acceptsLateAnswer({ ...interruptedRow(), payload: { answerRoute: 'inbox', lateAnswerDelivered: 'true' } })).toBe(false);
  });

  it('re-queues the original settlement once and ignores the edited retry answer', async() => {
    // risk: data accuracy — an edited retry must not change the saved answer or its provenance, or deliver twice.
    const store = new InterruptedRowStore();
    const original = interruptedRow();
    const answers = [{ question: question.question, selected: ['eu-west'] }];

    const first = await store.service.resolve({ id: 'interrupted-1', conversationId: 'asker-chat', action: 'answered', answers }, { kind: 'human' });
    const second = await store.service.resolve({ id: 'interrupted-1', conversationId: 'asker-chat', action: 'answered', answers }, { kind: 'human' });

    expect(first.settled).toBe(true);
    expect(second.settled).toBe(false);
    expect(store.queueLateAnswer).toHaveBeenCalledTimes(1);
    expect(store.row).toEqual({ ...original, attention: 'answered', answerDelivery: 'queued' });
    const [[record, queuedAnswers, body]] = store.queueLateAnswer.mock.calls;
    expect(record).toEqual(original);
    expect(queuedAnswers).toEqual(original.answers);
    expect(JSON.parse(body.slice(body.indexOf('\n') + 1))).toMatchObject({
      decisionId: original.id,
      answeredBy: original.answeredBy,
      settledAt: original.settledAt,
      questions: [{ question: question.question, selected: ['us-east'] }],
    });
    expect(store.pending.settleAs).not.toHaveBeenCalled();
  });

});
