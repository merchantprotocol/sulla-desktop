// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';

const now = 1_000;
const actionability = new DecisionActionability({ now: () => now });

function record(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'decision', conversationId: 'root', channel: 'sulla', title: 'Choose an option', kind: 'approval',
    status: 'pending', createdAt: 0, expiresAt: now + 100,
    ...overrides,
  };
}

describe('DecisionActionability', () => {
  it('marks a past-deadline approval expired and not actionable', () => {
    // risk: data accuracy — an approval the main process will reject cannot remain a live human action.
    const approval = record({ attention: 'active', expiresAt: now - 1 });
    expect(actionability.isExpired(approval)).toBe(true);
    expect(actionability.isLive(approval)).toBe(false);
    expect(actionability.isActionable(approval)).toBe(false);
    expect(actionability.isHumanActionable(approval)).toBe(false);
    expect(actionability.acceptsLateAnswer(approval)).toBe(false);
    expect(actionability.acceptsHumanAnswer(approval)).toBe(false);
    expect(actionability.shouldShowExpiryLabel(approval)).toBe(false);
  });

  it('keeps an expired active question out of live actions but permits its unanswered late response', () => {
    // risk: answerability — an expired question remains answerable only through the main process late-answer handler.
    const expired = record({ kind: 'question', status: 'expired', attention: 'active', expiresAt: now - 1 });
    const overdue = record({ kind: 'question', status: 'pending', attention: 'active', expiresAt: now - 1 });

    for (const question of [expired, overdue]) {
      expect(actionability.isExpired(question)).toBe(true);
      expect(actionability.isLive(question)).toBe(false);
      expect(actionability.isHumanActionable(question)).toBe(false);
      expect(actionability.acceptsLateAnswer(question)).toBe(true);
      expect(actionability.acceptsHumanAnswer(question)).toBe(true);
    }

    expect(actionability.acceptsHumanAnswer({ ...expired, answers: [{ question: 'Pick?', selected: ['A'] }] })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, supersededBy: 'newer' })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, payload: { lateAnswerDelivered: 'true' } })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, attention: 'dismissed' })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, status: 'answered', attention: 'answered' })).toBe(false);
  });

  it('keeps inbox questions actionable after their nominal deadline without an expiry label', () => {
    // risk: data accuracy — the durable inbox resolver accepts answers beyond its unused nominal expiresAt.
    const question = record({ kind: 'question', expiresAt: now - 1, payload: { answerRoute: 'inbox' } });
    expect(actionability.hasExpiry(question)).toBe(false);
    expect(actionability.isExpired(question)).toBe(false);
    expect(actionability.isLive(question)).toBe(true);
    expect(actionability.isHumanActionable(question)).toBe(true);
    expect(actionability.acceptsHumanAnswer(question)).toBe(true);
    expect(actionability.shouldShowExpiryLabel(question)).toBe(false);
  });

  it('keeps a pending request human-actionable and expiry-labelled before its deadline', () => {
    // risk: answerability — a valid pending request must remain counted until the main-process deadline.
    const pending = record({ expiresAt: now + 1 });
    expect(actionability.isExpired(pending)).toBe(false);
    expect(actionability.isHumanActionable(pending)).toBe(true);
    expect(actionability.shouldShowExpiryLabel(pending)).toBe(true);
  });
});
