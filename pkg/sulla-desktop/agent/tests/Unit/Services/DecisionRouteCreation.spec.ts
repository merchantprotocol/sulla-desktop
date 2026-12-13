// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DecisionService } from '../../../services/DecisionService';
import { DecisionCardTargetResolver } from '../../../services/DecisionCardTargetResolver';
import { DecisionRouteResolver } from '../../../services/DecisionRouteResolver';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import type { DecisionRouteEntry, DecisionRecord } from '@pkg/shared/decisions';

const chain: DecisionRouteEntry[] = [
  { threadId: 'parent-thread', channel: 'parent-channel', agentId: 'manager', jobId: 'job-1', taskIndex: 0, kind: 'agent' },
  { threadId: 'root-thread', channel: 'root-channel', agentId: 'human', kind: 'human' },
];

describe('decision route creation', () => {
  it('routes approvals and all questions through the persisted ancestor chain when one exists', async() => {
    // risk: authorization — task labels and legacy human-only metadata must not hide a verified ancestor route.
    const stored: DecisionRecord[] = [];
    const pending = {
      ancestry: vi.fn(async() => ['asker-thread', 'root-thread']),
      taskForThread: vi.fn(async() => null),
      findOpenQuestion: vi.fn(async() => undefined),
      findById: vi.fn(async(id: string) => stored.find(record => record.id === id)),
    };
    const decisions = {
      insert: vi.fn(async(record: DecisionRecord) => { stored.push(record) }),
      settle: vi.fn(async(id: string, status: string, record: DecisionRecord) => {
        const index = stored.findIndex(existing => existing.id === id);
        if (index < 0) return false;
        stored[index] = record;
        return status === record.status;
      }),
    };
    const routeResolver = { resolve: vi.fn(async(conversationId: string) => conversationId === 'chat-thread'
      ? [{ threadId: 'chat-thread', channel: 'chat-channel', agentId: 'human', kind: 'human' as const }]
      : chain) };
    const escalation = {
      start: vi.fn(async() => undefined), reconcile: vi.fn(async() => undefined), answerAsAgent: vi.fn(),
      authorize: vi.fn(async() => true), passFromResolveAs: vi.fn(async() => true), historyForAction: vi.fn(() => []),
    };
    const service = new DecisionService(undefined, { pendingDecisions: pending as any, decisions: decisions as any, routeResolver: routeResolver as any, escalation: escalation as any });
    const approval = await service.request({ kind: 'approval', conversationId: 'asker-thread', channel: 'child-channel', title: 'Approve?' });
    const plain = await service.requestQuestion({
      conversationId: 'asker-thread', channel: 'child-channel', title: 'Choose?', questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
    });
    const task = await service.requestQuestion({
      conversationId: 'asker-thread', channel: 'child-channel', title: 'Do this?', questions: [{ question: 'Run this on the Mac?', task: true, options: [{ label: 'Done' }] }],
    });
    const chatQuestion = await service.requestQuestion({
      conversationId: 'chat-thread', channel: 'chat-channel', title: 'Choose here?', questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
    });
    const consent = await service.request({
      kind: 'question', conversationId: 'asker-thread', channel: 'child-channel', title: 'First contact', payload: { decisionAuthority: 'human' },
    });

    expect(approval.record.route).toMatchObject({ authority: 'any', chain, holderIndex: 0, history: [] });
    expect(plain.record.route).toMatchObject({ authority: 'any', chain, holderIndex: 0, history: [] });
    expect(task.record.route).toMatchObject({ authority: 'any', chain, holderIndex: 0, history: [] });
    expect(chatQuestion.record.route).toBeUndefined();
    expect(consent.record.route).toMatchObject({ authority: 'any', chain, holderIndex: 0, history: [] });
    expect(routeResolver.resolve).toHaveBeenCalledTimes(5);
    expect(escalation.start).toHaveBeenCalledTimes(4);

    const resultPromise = approval.result;
    await expect(service.resolve({ id: approval.record.id, conversationId: 'asker-thread', action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    await expect(resultPromise).resolves.toMatchObject({ status: 'approved', answeredBy: { kind: 'human' } });
    expect(decisions.settle).toHaveBeenCalledWith(approval.record.id, 'approved', expect.objectContaining({ answeredBy: { kind: 'human' } }), expect.any(String));
    expect(decisions.settle.mock.calls[0][2]).toMatchObject({ route: { authority: 'any', chain, holderIndex: 0 } });
    expect(escalation.historyForAction).toHaveBeenCalledOnce();
  });

  it('keeps a promoted tab question in its own tab with no parent escalation and delivers human answers straight to its job mailbox', async() => {
    // risk: routing — promoted tabs must neither leak decisions to their originating parent nor lose human answer delivery.
    const stored = new Map<string, DecisionRecord>();
    const deliveredCards: Array<{ threadId: string; channel: string; decisionId: string }> = [];
    const jobMailbox: Array<{ jobId: string; taskIndex: number; body: string }> = [];
    const promotedTask = {
      jobId: 'job-promoted', taskIndex: 0, jobStatus: 'running', taskStatus: 'running',
      threadId: 'promoted-tab', parentThreadId: 'origin-root', parentChannel: 'sulla-desktop',
      parentJobId: null, label: 'Spin-off lead', agentId: 'builder',
      visibility: 'tab', promotedToTab: true, visible: true,
    };
    const pending = {
      ancestry: vi.fn(async() => ['promoted-tab', 'origin-root']),
      cardHop: vi.fn(async(threadId: string) => threadId === 'promoted-tab'
        ? { visible: true, parentThreadId: 'origin-root', parentChannel: 'sulla-desktop' }
        : null),
      taskForThread: vi.fn(async(threadId: string) => threadId === 'promoted-tab' ? promotedTask : null),
      findOpenQuestion: vi.fn(async() => undefined),
      findById: vi.fn(async(id: string) => structuredClone(stored.get(id))),
      recordJobAnswer: vi.fn(async(record: DecisionRecord, answers: DecisionRecord['answers']) => {
        const next: DecisionRecord = { ...record, status: 'answered', attention: 'answered', answers, answerDelivery: 'queued', answeredBy: { kind: 'human' } };
        stored.set(record.id, next);
        return structuredClone(next);
      }),
      markJobAnswerDelivered: vi.fn(async(id: string) => {
        const row = stored.get(id);
        if (!row) return false;
        stored.set(id, { ...row, answerDelivery: 'delivered' });
        return true;
      }),
      markJobAnswerUnavailable: vi.fn(async() => undefined),
      queueLateAnswer: vi.fn(),
    };
    const decisions = {
      insert: vi.fn(async(record: DecisionRecord) => { stored.set(record.id, structuredClone(record)) }),
    };
    const escalation = {
      start: vi.fn(async() => undefined), reconcile: vi.fn(async() => undefined), answerAsAgent: vi.fn(),
      authorize: vi.fn(async() => true), passFromResolveAs: vi.fn(async() => true), historyForAction: vi.fn(() => []),
    };
    const lateAnswers = new LateDecisionAnswerHandler(
      pending as any,
      { send: vi.fn(async() => true) },
      { send: vi.fn(async(jobId: string, taskIndex: number, body: string) => { jobMailbox.push({ jobId, taskIndex, body }); return true }) },
    );
    const service = new DecisionService(lateAnswers, {
      pendingDecisions: pending as any,
      decisions: decisions as any,
      routeResolver: new DecisionRouteResolver(pending),
      cardTargets: new DecisionCardTargetResolver(pending),
      cardWriter: { deliver: vi.fn(async(card: any) => { deliveredCards.push(card); return true }) } as any,
      escalation: escalation as any,
    });

    const { record } = await service.requestQuestion({
      conversationId: 'promoted-tab', channel: 'sulla-desktop', title: 'Ship Track 1?',
      questions: [{ question: 'Ready to ship?', options: [{ label: 'Yes' }, { label: 'Hold' }] }],
    });

    expect(record.route).toBeUndefined();
    expect(record.cardConversationId).toBe('promoted-tab');
    expect(escalation.start).not.toHaveBeenCalled();
    expect(deliveredCards).toEqual([expect.objectContaining({ decisionId: record.id, threadId: 'promoted-tab', channel: 'sulla-desktop' })]);

    const receipt = await service.resolve({
      id: record.id, conversationId: 'promoted-tab', action: 'answered',
      answers: [{ question: 'Ready to ship?', selected: ['Yes'] }],
    }, { kind: 'human' });

    expect(receipt).toMatchObject({ settled: true, conversationId: 'promoted-tab' });
    expect(jobMailbox).toHaveLength(1);
    expect(jobMailbox[0]).toMatchObject({ jobId: 'job-promoted', taskIndex: 0 });
    expect(jobMailbox[0].body).toContain('Answer: Yes');
    expect(stored.get(record.id)).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'delivered' });
  });
});
