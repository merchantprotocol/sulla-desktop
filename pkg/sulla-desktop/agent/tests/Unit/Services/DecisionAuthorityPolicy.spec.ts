// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { DecisionAuthorityPolicy } from '../../../services/DecisionAuthorityPolicy';

const question = { kind: 'question' as const, title: 'First contact', questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }] };

describe('DecisionAuthorityPolicy', () => {
  const policy = new DecisionAuthorityPolicy();

  it('allows any verified ancestor action regardless of legacy human-only labels', () => {
    // risk: permissions — a legacy task/consent label must not lock ancestors out of answering or approving a worker decision.
    const approval = { ...question, kind: 'approval' as const, payload: { decisionAuthority: 'human' } };
    const taskQuestion = { ...question, questions: [{ ...question.questions[0], task: true }], route: { authority: 'human' } as any };

    expect(policy.classify(approval)).toBe('any');
    expect(policy.classify(taskQuestion)).toBe('any');
    expect(policy.allows(approval, 'approve', 'agent')).toBe(true);
    expect(policy.allows(approval, 'deny', 'agent')).toBe(true);
    expect(policy.allows(approval, 'approve', 'human')).toBe(true);
    expect(policy.allows(taskQuestion, 'answer', 'agent')).toBe(true);
    expect(policy.allows(question, 'pass', 'agent')).toBe(true);
    expect(policy.allows(question, 'answer', 'human')).toBe(true);
  });

  it('keeps action shape aligned with the decision kind', () => {
    // risk: data integrity — an approval must not be persisted as an ordinary answer or a question as an approval.
    const approval = { ...question, kind: 'approval' as const };
    expect(policy.allows(approval, 'answer', 'agent')).toBe(false);
    expect(policy.allows(approval, 'pass', 'human')).toBe(false);
    expect(policy.allows(question, 'approve', 'agent')).toBe(false);
    expect(policy.allows(question, 'deny', 'human')).toBe(false);
  });
});
