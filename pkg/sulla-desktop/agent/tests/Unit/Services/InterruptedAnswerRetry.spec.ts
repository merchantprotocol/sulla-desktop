// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DecisionService } from '../../../services/DecisionService';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';

import type { DecisionRecord } from '@pkg/shared/decisions';

const question = { question: 'Which region?', options: [{ label: 'us-east' }, { label: 'eu-west' }] };

function interruptedRow(): DecisionRecord {
  return {
    id: 'interrupted-1', conversationId: 'asker-chat', channel: 'sulla-desktop', title: 'Which region?', kind: 'question',
    status: 'answered', attention: 'active', answerDelivery: 'interrupted', createdAt: 1, expiresAt: 2,
    answeredBy: { kind: 'human' }, answers: [{ question: question.question, selected: ['us-east'] }],
    questions: [question], payload: { answerRoute: 'inbox' },
    route: { authority: 'any', holderIndex: 0, holderSince: 1, history: [], chain: [
      { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', kind: 'agent' },
      { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
    ] },
  };
}

describe('an answer with unknown legacy delivery', () => {
  it.each(['answered', 'pending', 'expired'] as const)('refuses to resend an interrupted %s record from Chat or Decide', async(status) => {
    // risk: duplicate agent input — an interrupted legacy turn may already have accepted the original answer.
    const original = { ...interruptedRow(), status };
    const pending = {
      findById: vi.fn(async() => structuredClone(original)),
      settleAs: vi.fn(async() => false),
      queueLateAnswer: vi.fn(),
      recordQuestionAnswer: vi.fn(),
      markQuestionAnswerDelivered: vi.fn(),
    };
    const send = vi.fn(async() => true);
    const handler = new LateDecisionAnswerHandler(pending, { find: async(id: string) => ({ id }) }, { send });
    const service = new DecisionService(handler, { pendingDecisions: pending as any, decisions: {} as any });
    const actionability = new DecisionActionability({ now: () => 10 });
    const response = { id: original.id, conversationId: original.conversationId, action: 'answered' as const,
      answers: [{ question: question.question, selected: ['eu-west'] }] };

    expect(actionability.acceptsHumanAnswer(original)).toBe(false);
    await expect(service.resolve(response, { kind: 'human' })).resolves.toMatchObject({ settled: false });
    await expect(handler.handle(original, response)).resolves.toMatchObject({ settled: false });
    expect(pending.recordQuestionAnswer).not.toHaveBeenCalled();
    expect(pending.queueLateAnswer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(original.answers?.[0].selected).toEqual(['us-east']);
  });
});
