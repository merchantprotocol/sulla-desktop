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

    expect(actionability.isExpired(expired)).toBe(true);
    expect(actionability.isLive(expired)).toBe(false);
    expect(actionability.isHumanActionable(expired)).toBe(false);
    expect(actionability.acceptsLateAnswer(expired)).toBe(true);
    expect(actionability.acceptsHumanAnswer(expired)).toBe(true);
    expect(actionability.canDismiss(expired)).toBe(true);

    expect(actionability.acceptsHumanAnswer({ ...expired, answers: [{ question: 'Pick?', selected: ['A'] }] })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, supersededBy: 'newer' })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, payload: { lateAnswerDelivered: 'true' } })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, attention: 'dismissed' })).toBe(false);
    expect(actionability.acceptsHumanAnswer({ ...expired, status: 'answered', attention: 'answered' })).toBe(false);
  });

  // Story: The client never offers an answer action after the asking agent ended, but ordinary expired questions remain late-answerable
  // Asked: 2026-12-10 · Source: Coding Manager follow-up for #3696
  // Catches: an asker-ended card offering a dead submit action or the terminal rule disabling ordinary late answers
  it('makes asker-ended expiry terminal without changing ordinary expired question actions', () => {
    const ordinary = record({ kind: 'question', status: 'expired', attention: 'active', expiresAt: now - 1 });
    const askerEnded = { ...ordinary, attention: undefined, expiredReason: 'asker_ended' as const };

    expect(actionability.acceptsLateAnswer(askerEnded)).toBe(false);
    expect(actionability.acceptsHumanAnswer(askerEnded)).toBe(false);
    expect(actionability.acceptsLateAnswer(ordinary)).toBe(true);
    expect(actionability.acceptsHumanAnswer(ordinary)).toBe(true);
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

  it('refuses a late answer for a pending non-inbox question past its deadline that the main process has not marked expired', () => {
    // risk: answerability — without its waiter the main process answers "Request is no longer waiting", so the card must not offer submit.
    const overdue = record({ kind: 'question', status: 'pending', attention: 'active', expiresAt: now - 1 });
    expect(actionability.isExpired(overdue)).toBe(true);
    expect(actionability.isHumanActionable(overdue)).toBe(false);
    expect(actionability.acceptsLateAnswer(overdue)).toBe(false);
    expect(actionability.acceptsHumanAnswer(overdue)).toBe(false);
  });

  it('lets the human late-answer an expired agent-held question without counting it as with an agent', () => {
    // risk: answerability — the main process settles an expired agent-held question for the human through answerAsHuman.
    const route: NonNullable<DecisionRecord['route']> = {
      authority: 'any', holderIndex: 0, holderSince: 0, history: [],
      chain: [{ threadId: 'manager', channel: 'codex', agentId: 'coding-manager', kind: 'agent' }, { threadId: 'root', channel: 'sulla', agentId: 'human', kind: 'human' }],
    };
    for (const expired of [
      record({ kind: 'question', status: 'expired', attention: 'active', expiresAt: now - 1, route }),
      record({ kind: 'question', status: 'pending', attention: 'active', expiresAt: now - 1, route }),
    ]) {
      expect(actionability.isHeldByAgent(expired)).toBe(false);
      expect(actionability.isHumanActionable(expired)).toBe(false);
      expect(actionability.acceptsLateAnswer(expired)).toBe(true);
      expect(actionability.canDismiss(expired)).toBe(true);
    }
  });

  it('keeps a live agent-notified question answerable and dismissible by the human', () => {
    // risk: answerability — route notification must not lock the human out of an open question.
    const live = record({
      kind: 'question', status: 'pending', attention: 'active', expiresAt: now + 100,
      route: {
        authority: 'any', holderIndex: 0, holderSince: 0, history: [],
        chain: [{ threadId: 'manager', channel: 'codex', agentId: 'coding-manager', kind: 'agent' }, { threadId: 'root', channel: 'sulla', agentId: 'human', kind: 'human' }],
      },
    });
    expect(actionability.isHeldByAgent(live)).toBe(true);
    expect(actionability.isHumanActionable(live)).toBe(true);
    expect(actionability.acceptsLateAnswer(live)).toBe(false);
    expect(actionability.acceptsHumanAnswer(live)).toBe(true);
    expect(actionability.canDismiss(live)).toBe(true);
  });

  it('keeps a live ancestor-routed approval actionable by the human too', () => {
    // risk: authorization — open approvals are not restricted to the route's current notification target.
    const approval = record({
      kind: 'approval', status: 'pending', attention: 'active', expiresAt: now + 100,
      route: { authority: 'any', holderIndex: 0, holderSince: 0, history: [],
        chain: [{ threadId: 'manager', channel: 'codex', agentId: 'manager', kind: 'agent' }, { threadId: 'root', channel: 'sulla', agentId: 'human', kind: 'human' }] },
    });
    expect(actionability.isHeldByAgent(approval)).toBe(true);
    expect(actionability.isHumanActionable(approval)).toBe(true);
  });

  it('closes an expired Files publish approval', () => {
    // risk: permissions — the main process refuses a Files publish decision after expiresAt; approvals never take late answers.
    const publish = record({ status: 'pending', attention: 'active', expiresAt: now - 1, payload: { filesPublishRequestId: 'publish-1' } });
    expect(actionability.isHumanActionable(publish)).toBe(false);
    expect(actionability.acceptsHumanAnswer(publish)).toBe(false);
    expect(actionability.canDismiss(publish)).toBe(false);
    expect(actionability.filterHumanActionable([publish])).toEqual([]);
  });

  it('mirrors the conversation list SQL active split used for history paging', () => {
    // risk: data accuracy — a paging cursor that disagrees with the server skips or repeats history rows.
    const expiredQuestion = record({ kind: 'question', status: 'expired', attention: 'active', expiresAt: now - 10_000_000 });
    expect(actionability.isRetainedActive(expiredQuestion)).toBe(true);
    expect(actionability.isRetainedActive(record({ kind: 'question', status: 'deferred', attention: undefined, expiresAt: now - 1 }))).toBe(true);
    expect(actionability.isRetainedActive({ ...expiredQuestion, attention: 'dismissed' })).toBe(false);
    expect(actionability.isRetainedActive({ ...expiredQuestion, attention: undefined })).toBe(false);
    expect(actionability.isRetainedActive({ ...expiredQuestion, status: 'answered' })).toBe(false);
    expect(actionability.isRetainedActive(record({ expiresAt: now - 1 }))).toBe(false);
    expect(actionability.isRetainedActive(record({ expiresAt: now + 1 }))).toBe(true);
  });
});
