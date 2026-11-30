// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { ApprovalTranscriptProjector } from '../../../../pages/chat/services/ApprovalTranscriptProjector';
import type { DecisionRecord } from '@pkg/shared/decisions';

describe('ApprovalTranscriptProjector', () => {
  it('rebuilds a pending child approval from the root conversation decision after reload', () => {
    // risk: user consent — a hidden child approval must still be visible/actionable when the root transcript has no card message.
    const record: DecisionRecord = {
      id: 'child-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'child-channel', kind: 'approval', status: 'pending', title: 'Publish this agent?', toolName: 'files_request_publish',
      createdAt: 100, expiresAt: 700, payload: { filesPublishRequestId: 'request-1' },
      approvalPresentation: { reason: 'Publishing makes the draft available.', command: 'Files draft publication', origin: { kind: 'files_publish' } },
      requestedBy: { agentId: 'codex-luna-worker', label: 'Publish the agent', jobId: 'job-1', taskIndex: 2 },
    };

    const projector = new ApprovalTranscriptProjector();
    const projected = projector.project([], [record], 'root-thread');
    // Once decided from this card, the card stays so the human sees the outcome.
    expect(projector.project([], [{ ...record, status: 'approved' }], 'root-thread')).toHaveLength(1);

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: 'tool_approval', approvalId: record.id, title: record.title, reason: record.approvalPresentation.reason,
      command: record.approvalPresentation.command, expiresAt: record.expiresAt, origin: record.approvalPresentation.origin,
      requestedBy: { agentId: 'codex-luna-worker', label: 'Publish the agent' },
    });
  });

  it('does not duplicate a transcript card or project settled and unrelated approvals', () => {
    // risk: consent integrity — reload recovery must only add the exact active approval, once.
    const base: DecisionRecord = {
      id: 'approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'channel', kind: 'approval', status: 'pending', title: 'Publish?', toolName: 'files_request_publish',
      createdAt: 100, expiresAt: 700, payload: { filesPublishRequestId: 'request-1' },
    };
    const transcript = [{ id: 'existing', kind: 'tool_approval', approvalId: base.id, createdAt: 100 } as any];

    expect(new ApprovalTranscriptProjector().project(transcript, [
      base,
      { ...base, id: 'settled', status: 'approved' },
      { ...base, id: 'other', relatedConversationIds: ['other-thread'] },
    ], 'root-thread')).toEqual(transcript);
  });

  it('projects descendant questions and approvals to the root using durable ancestry and canonical ids only', () => {
    // risk: consent integrity — only the exact persisted root ancestry can surface a child action in the human transcript.
    const approval: DecisionRecord = {
      id: 'descendant-approval', conversationId: 'grandchild-thread', relatedConversationIds: ['grandchild-thread', 'child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'approval', status: 'pending', title: 'Publish the migration?', toolName: 'run_migration',
      createdAt: 100, expiresAt: 900, requestedBy: { agentId: 'codex-sol-worker', label: 'Migration worker' },
      approvalPresentation: { reason: 'Apply the reviewed schema change.', command: 'run_migration --safe', origin: { kind: 'tool' } },
    };
    const question: DecisionRecord = {
      id: 'descendant-question', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-luna-worker', kind: 'question', status: 'pending', title: 'Device setup', createdAt: 200, expiresAt: 1_000,
      requestedBy: { agentId: 'codex-luna-worker', label: 'Device helper' },
      questions: [{ question: 'Which device?', task: true, command: 'open --device', options: [{ label: 'iMac' }] }],
    };
    const wrongRoot: DecisionRecord = { ...question, id: 'unrelated-question', relatedConversationIds: ['child-thread', 'different-root'] };
    const projector = new ApprovalTranscriptProjector();

    const cards = projector.project([], [approval, question, question, wrongRoot], 'root-thread', true);
    expect(cards.map(card => card.kind === 'tool_approval' ? card.approvalId : card.kind === 'tool_question' ? card.questionId : undefined))
      .toEqual(['descendant-approval', 'descendant-question']);
    expect(cards[0]).toMatchObject({ kind: 'tool_approval', id: 'decision-approval-descendant-approval', approvalId: approval.id, command: 'run_migration --safe' });
    expect(cards[1]).toMatchObject({ kind: 'tool_question', id: 'decision-question-descendant-question', questionId: question.id, questions: question.questions });
    expect(projector.project([], [approval, question], 'root-thread', true)).toHaveLength(2);
    expect(new ApprovalTranscriptProjector().project([], [question], 'different-root', true)).toEqual([]);
    expect(new ApprovalTranscriptProjector().project([], [question], 'child-thread', false)).toEqual([]);

    // A child keeps the card on its own transcript; projection never moves it to a parent or adds a second copy there.
    const childMessage = { id: 'original-task', kind: 'tool_question', questionId: question.id, createdAt: 200 } as any;
    expect(new ApprovalTranscriptProjector().project([childMessage], [question], 'child-thread', false)).toEqual([childMessage]);
  });

  it('deduplicates generic descendant approvals against their original card and retains settled outcomes', () => {
    // risk: consent integrity — a non-Files approval must appear once in its exact root, and its final decision must remain visible.
    const createdAt = Date.now();
    const approval: DecisionRecord = {
      id: 'generic-child-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'approval', status: 'pending', title: 'Run the migration?', toolName: 'run_migration',
      createdAt, expiresAt: createdAt + 60_000, payload: { operation: 'migration' },
    };
    const projector = new ApprovalTranscriptProjector();
    const projected = projector.project([], [approval], 'root-thread', true);

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: 'tool_approval', approvalId: approval.id, decision: 'pending' });

    const original = { id: 'original-child-card', kind: 'tool_approval', approvalId: approval.id, createdAt } as any;
    expect(projector.project([original], [approval], 'root-thread', true)).toEqual([original]);

    const settled = projector.project([], [{ ...approval, status: 'approved', attention: 'answered' }], 'root-thread', true);
    expect(settled).toHaveLength(1);
    expect(settled[0].id).toBe(projected[0].id);
    expect(settled[0]).toMatchObject({ kind: 'tool_approval', approvalId: approval.id, decision: 'approved' });
    expect(projector.project([], [], 'root-thread', true)[0]).toMatchObject({ approvalId: approval.id, decision: 'approved' });

    expect(new ApprovalTranscriptProjector().project([], [approval], 'other-root', true)).toEqual([]);
  });

  it('assigns legacy decisions without cardConversationId to one canonical chat owner', () => {
    // risk: consent integrity — pre-outbox rows must not rebuild the same answerable card in every ancestor chat.
    const ancestry = ['hidden-agent-thread', 'visible-tab', 'root-chat'];
    const expiresAt = Date.now() + 60_000;
    const legacyPublish: DecisionRecord = {
      id: 'legacy-publish', conversationId: ancestry[0], relatedConversationIds: ancestry,
      channel: 'agent', kind: 'approval', status: 'pending', title: 'Publish?', createdAt: 100, expiresAt,
      payload: { filesPublishRequestId: 'publish-1' },
    };
    const legacyApproval: DecisionRecord = {
      id: 'legacy-approval', conversationId: ancestry[0], relatedConversationIds: ancestry,
      channel: 'agent', kind: 'approval', status: 'pending', title: 'Run?', createdAt: 200, expiresAt,
      payload: { operation: 'run' },
    };
    const legacyQuestion: DecisionRecord = {
      id: 'legacy-question', conversationId: ancestry[0], relatedConversationIds: ancestry,
      channel: 'agent', kind: 'question', status: 'pending', title: 'Choose?', createdAt: 300, expiresAt,
      questions: [{ question: 'Choose?', options: [{ label: 'A' }] }],
    };
    const decisions = [legacyPublish, legacyApproval, legacyQuestion];

    const rootCards = new ApprovalTranscriptProjector().project([], decisions, 'root-chat', true);
    const tabCards = new ApprovalTranscriptProjector().project([], decisions, 'visible-tab', true);

    expect(rootCards.map(card => card.kind === 'tool_approval' ? card.approvalId : card.questionId))
      .toEqual(['legacy-publish', 'legacy-approval', 'legacy-question']);
    expect(rootCards.every(card => card.kind === 'tool_approval' ? card.decision === 'pending' : card.status === 'pending')).toBe(true);
    expect(tabCards).toEqual([]);
  });

  it('keeps the same projected question card settled in place after its durable outcome changes', () => {
    // risk: user acknowledgement — completion must update the root card rather than remove it or duplicate its task.
    const pending: DecisionRecord = {
      id: 'root-task', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'question', status: 'pending', title: 'Install the driver', createdAt: 100, expiresAt: 900,
      questions: [{ question: 'Install the driver?', task: true, options: [{ label: 'Done' }] }],
    };
    const projector = new ApprovalTranscriptProjector();
    const first = projector.project([], [pending], 'root-thread', true)[0];
    const settledRecord: DecisionRecord = {
      ...pending, status: 'answered', attention: 'answered', answerDelivery: 'unavailable',
      answers: [{ question: 'Install the driver?', selected: ['Done'] }],
    };
    const settled = projector.project([], [settledRecord], 'root-thread', true)[0];
    const reloaded = new ApprovalTranscriptProjector().project([], [settledRecord], 'root-thread', true);

    expect(settled.id).toBe(first.id);
    expect(settled).toMatchObject({ kind: 'tool_question', questionId: pending.id, status: 'answered', answers: [{ selected: ['Done'] }] });
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].id).toBe(first.id);
  });

  it('rebuilds an expired active question as a late-answerable chat card', () => {
    // risk: answerability — reloading a transcript must not turn an accepted late answer into a disabled timed-out card.
    const expiredQuestion: DecisionRecord = {
      id: 'expired-child-question', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'question', status: 'expired', attention: 'active',
      title: 'Pick a path?', createdAt: 100, expiresAt: Date.now() - 1,
      questions: [{ question: 'Pick a path?', options: [{ label: 'A' }] }],
    };

    const projected = new ApprovalTranscriptProjector().project([], [expiredQuestion], 'root-thread', true);

    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: 'tool_question', questionId: expiredQuestion.id, status: 'pending' });
  });

  it('places rebuilt child cards in the conversation timeline, not after the latest message', () => {
    // risk: human consent context — a request must appear next to the conversation it was raised in.
    const question: DecisionRecord = {
      id: 'timeline-question', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-luna-worker', kind: 'question', status: 'pending', title: 'Card test', createdAt: 200, expiresAt: Date.now() + 60_000,
      requestedBy: { agentId: 'codex-luna-worker', label: 'Test worker' },
      questions: [{ question: 'Do you see this?', options: [{ label: 'Yes' }] }],
    };
    const before = { id: 'before', kind: 'user', createdAt: 100 } as any;
    const after = { id: 'after', kind: 'assistant', createdAt: 300 } as any;
    const latest = { id: 'latest', kind: 'user', createdAt: 400 } as any;

    const timeline = new ApprovalTranscriptProjector().project([before, after, latest], [question], 'root-thread', true);

    expect(timeline.map(message => message.id)).toEqual(['before', 'decision-question-timeline-question', 'after', 'latest']);
  });
});
