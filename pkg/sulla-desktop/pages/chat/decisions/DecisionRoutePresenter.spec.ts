// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import { DecisionConversationTargetResolver } from './DecisionConversationTargetResolver';
import { DecisionRoutePresenter } from './DecisionRoutePresenter';

const now = Date.UTC(2026, 10, 25, 15, 0);
const deadline = Date.UTC(2026, 10, 25, 15, 25);
const presenter = new DecisionRoutePresenter({ now: () => now });

function record(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id: 'decision-1', conversationId: 'root', channel: 'sulla', title: 'Pick a path?', kind: 'question',
    status: 'pending', createdAt: Date.UTC(2026, 10, 25, 14, 19), expiresAt: Date.UTC(2026, 10, 25, 15, 40),
    requestedBy: { agentId: 'codex-luna-worker' },
    route: {
      authority: 'any',
      chain: [
        { threadId: 'manager', channel: 'codex', agentId: 'coding-manager', kind: 'agent' },
        { threadId: 'sulla', channel: 'sulla', agentId: 'sulla', kind: 'agent' },
        { threadId: 'root', channel: 'sulla', agentId: 'human', kind: 'human' },
      ],
      holderIndex: 0,
      holderSince: Date.UTC(2026, 10, 25, 14, 22),
      holderDeadline: deadline,
      history: [],
    },
    ...overrides,
  };
}

describe('DecisionRoutePresenter', () => {
  it('labels the current holder and remaining three-level chain', () => {
    // risk: consent visibility — the human must see which agent has the choice and who receives it next.
    const view = presenter.present(record());
    expect(view.holderLabel).toBe('Coding Manager');
    expect(view.holderLine).toBe('With Coding Manager until 3:25 PM');
    expect(view.secondaryLine).toBe('· then Sulla, then you');
    expect(view.trail[0]).toMatchObject({ time: '2:19 PM', actorLabel: 'Codex Luna Worker', actorInitial: 'L', actionLabel: 'asked' });
    expect(view.trail[1]).toMatchObject({ time: 'now', actorLabel: 'Coding Manager', actorRole: 'mgr', actionLabel: 'With Coding Manager until 3:25 PM', current: true });
    const labeled = record({ route: { ...record().route!, chain: [{ ...record().route!.chain[0], label: 'Product Lead' }, ...record().route!.chain.slice(1)] as any } });
    expect(presenter.present(labeled).holderLabel).toBe('Product Lead');
  });

  it('uses the channel label when a legacy requester has no agent id', () => {
    // risk: reliability — a partial persisted requester must not crash decision presentation.
    const legacyRequester = record({ requestedBy: { jobId: 'synthetic-job' }, channel: 'support-team' });
    expect(presenter.present(legacyRequester).requesterLabel).toBe('Support Team');
  });

  it('formats a holder deadline as a localized hour and minute', () => {
    // risk: time accuracy — a wrong lease time can make an escalation appear stuck or prematurely urgent.
    const expected = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(deadline));
    expect(presenter.present(record()).holderLine).toBe(`With Coding Manager until ${expected}`);
  });

  it('classifies human-held, agent-held, and settled records', () => {
    // risk: authorization — an agent-held decision is surfaced separately while human controls stay available.
    const humanHeld = record({ route: { ...record().route!, holderIndex: 2 } });
    const agentHeld = record();
    const settled = record({ status: 'answered', answeredBy: { kind: 'human' } });
    expect(presenter.present(humanHeld).turn).toBe('yours');
    expect(presenter.present(agentHeld).turn).toBe('with-agent');
    expect(presenter.present(settled).turn).toBe('settled');
  });

  it('keeps records without a route on the legacy presentation path', () => {
    // risk: backwards compatibility — older decisions must not acquire escalation UI or invented trail data.
    const view = presenter.present(record({ route: undefined }));
    expect(view.hasRoute).toBe(false);
    expect(view.trail).toEqual([]);
  });

  it('attributes settled answers to the actual human or agent', () => {
    // risk: actor attribution — users must know when an agent settled a decision instead of them.
    const answered = record({
      status: 'answered',
      answeredBy: { kind: 'agent', agentId: 'coding-manager' },
      answers: [{ question: 'Pick a path?', selected: ['Option A', 'Option C'] }],
      route: { ...record().route!, history: [{ threadId: 'manager', agentId: 'coding-manager', action: 'answered', at: deadline }] },
    });
    const human = record({ status: 'answered', answeredBy: { kind: 'human' } });
    expect(presenter.present(answered).answeredByLabel).toBe('Answered by Coding Manager');
    expect(presenter.present(answered).answerSummary).toBe('Option A, Option C');
    expect(presenter.present(human).answeredByLabel).toBe('Answered by you');
  });

  it('uses the signed-in human name for initials and falls back to You with Y', () => {
    // risk: actor attribution — human-held and human-history rows must identify the signed-in user without a hardcoded person.
    const namedPresenter = new DecisionRoutePresenter({ now: () => now }, () => 'Jonathon Byrdziak');
    const humanAction = record({ route: {
      ...record().route!,
      holderIndex: 2,
      history: [{ threadId: 'root', agentId: 'human', action: 'passed', at: deadline }],
    } });
    const namedView = namedPresenter.present(humanAction);
    expect(namedView.holderInitial).toBe('J');
    expect(namedView.trail[1]).toMatchObject({ actorLabel: 'Jonathon Byrdziak', actorInitial: 'J' });

    const fallbackView = presenter.present(record({ route: {
      ...record().route!,
      holderIndex: 2,
      history: [{ threadId: 'root', agentId: 'human', action: 'passed', at: deadline }],
    } }));
    expect(fallbackView.holderInitial).toBe('Y');
    expect(fallbackView.trail[1]).toMatchObject({ actorLabel: 'You', actorInitial: 'Y' });
  });

  it('shows when the human received the current turn and uses the outlined-you actor role', () => {
    // risk: answerability — the human must see when a decision reached them, not a misleading live-agent “now”.
    const reached = Date.UTC(2026, 10, 25, 15, 21);
    const currentHuman = record({ route: {
      ...record().route!, holderIndex: 2, holderSince: reached,
      history: [{ threadId: 'sulla', agentId: 'sulla', action: 'passed', at: reached }],
    } });
    const humanRow = presenter.present(currentHuman).trail.at(-1);
    const reachedLabel = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(reached));
    expect(humanRow).toMatchObject({ time: reachedLabel, timestamp: reached, actorLabel: 'You', actorInitial: 'Y', actorKind: 'human', actorRole: 'you', current: true });

    const agentRow = presenter.present(record()).trail.at(-1);
    expect(agentRow).toMatchObject({ time: 'now', actorInitial: 'C', actorKind: 'agent', actorRole: 'mgr', current: true });
  });

  it('derives main, manager, worker, and human marker roles from route ancestry', () => {
    // risk: actor attribution — marker shape must follow persisted ancestry, never a model label.
    const routed = record({ route: {
      ...record().route!, history: [{ threadId: 'sulla', agentId: 'sulla', action: 'passed', at: deadline }],
    } });
    const view = presenter.present(routed);
    expect(view.requesterRole).toBe('wrk');
    expect(presenter.present(record()).holderRole).toBe('mgr');
    expect(view.trail[0].actorRole).toBe('wrk');
    expect(view.trail[1].actorRole).toBe('main');
    expect(view.trail[2].actorRole).toBe('mgr');
    const humanTurn = presenter.present(record({ route: { ...record().route!, holderIndex: 2 } }));
    expect(humanTurn.holderRole).toBe('you');
    expect(humanTurn.trail.at(-1)?.actorRole).toBe('you');
  });

  it('derives counts from the shared predicate for routed and legacy items', () => {
    // risk: data accuracy — stale external counts must not inflate the human-actionable total.
    const yours = record({ id: 'human-turn', route: { ...record().route!, holderIndex: 2 } });
    const withAgent = record({ id: 'agent-turn' });
    const settled = record({ id: 'settled', status: 'answered', answeredBy: { kind: 'human' } });
    const legacy = record({ id: 'legacy', route: undefined });
    const groups = presenter.group([yours, withAgent, settled, legacy]);
    expect(groups.yourTurn.map(item => item.record.id)).toEqual(['human-turn']);
    expect(groups.withAgent.map(item => item.record.id)).toEqual(['agent-turn']);
    expect(groups.settled.map(item => item.record.id)).toEqual(['settled']);
    expect(presenter.counts([yours, withAgent, settled, legacy])).toEqual({ yourTurn: 2, withAgent: 1 });
  });

  it('groups expired approvals as settled, keeps inbox questions counted without expiry labels, and matches the rail count', () => {
    // risk: data accuracy — the visible human-actionable list, route groups and navigation badge must share one deadline rule.
    const expiredApproval = record({
      id: 'expired-approval', kind: 'approval', expiresAt: now - 1,
      route: { ...record().route!, holderIndex: 2 },
    });
    const inboxQuestion = record({
      id: 'inbox-question', kind: 'question', expiresAt: now - 1, payload: { answerRoute: 'inbox' },
      route: { ...record().route!, holderIndex: 2, holderDeadline: undefined },
    });
    const futureApproval = record({
      id: 'future-approval', kind: 'approval', expiresAt: now + 1,
      route: { ...record().route!, holderIndex: 2 },
    });
    const records = [expiredApproval, inboxQuestion, futureApproval];
    const actionability = new DecisionActionability({ now: () => now });
    const railItems = actionability.filterHumanActionable(records);
    const groups = presenter.group(records);

    expect(groups.settled.map(item => item.record.id)).toContain('expired-approval');
    expect(presenter.present(expiredApproval).trail.at(-1)).toMatchObject({ actorKind: 'human', actorRole: 'you' });
    expect(groups.yourTurn.map(item => item.record.id)).toEqual(expect.arrayContaining(['inbox-question', 'future-approval']));
    expect(presenter.present(expiredApproval)).toMatchObject({ turn: 'settled', statusLabel: 'Expired', holderLine: 'Expired' });
    expect(presenter.present(inboxQuestion)).toMatchObject({ turn: 'yours', statusLabel: 'Your turn', secondaryLine: undefined, statusTimeLabel: '' });
    expect(presenter.present(inboxQuestion).trail.at(-1)?.actionLabel).toBe('Your turn');
    expect(railItems).toHaveLength(groups.yourTurn.length);
    expect(presenter.counts(records).yourTurn).toBe(railItems.length);
  });

  it('counts an expired active question as settled while exposing its late-answer capability', () => {
    // risk: data accuracy — an expired request is not a live turn or rail count even when its chat answer remains valid.
    const expiredQuestion = record({
      id: 'expired-question', status: 'expired', attention: 'active', expiresAt: now - 1,
      route: { ...record().route!, holderIndex: 2 },
    });
    const actionability = new DecisionActionability({ now: () => now });
    const groups = presenter.group([expiredQuestion]);
    const presentation = presenter.present(expiredQuestion);

    expect(actionability.isHumanActionable(expiredQuestion)).toBe(false);
    expect(actionability.filterHumanActionable([expiredQuestion])).toEqual([]);
    expect(groups.yourTurn).toEqual([]);
    expect(groups.settled.map(item => item.record.id)).toEqual(['expired-question']);
    expect(presenter.counts([expiredQuestion]).yourTurn).toBe(0);
    expect(presentation).toMatchObject({ turn: 'settled', statusLabel: 'Expired', acceptsLateAnswer: true });
    expect(presentation.secondaryLine).not.toMatch(/^Expires /);
  });

  it('counts an expired agent-held question as neither with-agent nor your turn but keeps it late-answerable', () => {
    // risk: data accuracy — an agent hold ends at expiry; the human may still answer, so it must not sit in the With-agent count.
    const expiredHeld = record({ id: 'expired-held', status: 'expired', attention: 'active', expiresAt: now - 1 });
    const liveHeld = record({ id: 'live-held' });
    expect(presenter.counts([expiredHeld, liveHeld])).toEqual({ yourTurn: 0, withAgent: 1 });
    expect(presenter.present(expiredHeld)).toMatchObject({ turn: 'settled', acceptsLateAnswer: true });
    expect(presenter.present(liveHeld)).toMatchObject({ turn: 'with-agent', acceptsLateAnswer: false });
  });

  it('punctuates an automatic timeout as a completed escalation note', () => {
    // risk: accountability — a timeout must read as an automatic move, not an action by the human.
    const timedOut = record({ route: { ...record().route!, history: [{
      threadId: 'manager', agentId: 'coding-manager', action: 'timeout', at: deadline,
    }] } });
    expect(presenter.present(timedOut).trail[1].actionLabel).toBe('ran out of time after 1h 6m. Moved up with no note.');
  });

  it('sanitizes untrusted history notes to plain text without markdown or links', () => {
    // risk: untrusted input — agent notes must not render markdown, links, or HTML in a decision card.
    const routed = record({
      route: { ...record().route!, history: [{
        threadId: 'manager', agentId: 'coding-manager', action: 'passed', at: deadline,
        note: '**See [details](https://example.test) and https://unsafe.test**\n> move ahead <img src=x>',
      }] },
    });
    expect(presenter.present(routed).trail[1]).toMatchObject({ time: '3:25 PM', actorLabel: 'Coding Manager', actorInitial: 'C', actionLabel: 'passed it up after 1h 6m', note: 'See details and move ahead' });
  });
});

describe('DecisionConversationTargetResolver', () => {
  const resolver = new DecisionConversationTargetResolver();

  it('opens the human root chat for a decision raised in a hidden sub-agent thread', () => {
    // risk: answerability — the visible root transcript must load the actionable decision card, not the hidden requester thread.
    const routed = record({
      conversationId: 'hidden-subagent',
      relatedConversationIds: ['hidden-subagent'],
      route: { ...record().route!, chain: [
        { threadId: 'parent-agent', channel: 'codex', agentId: 'coding-manager', kind: 'agent' },
        { threadId: 'root', channel: 'sulla', agentId: 'human', kind: 'human' },
      ] },
    });
    expect(resolver.resolve(routed)).toBe('root');
  });

  it('uses a related root when an older routed record has no human chain entry', () => {
    // risk: answerability — related conversations keep escalated records reachable when route metadata is partial.
    const partialRoute = record({ conversationId: 'hidden-subagent', route: {
      ...record().route!,
      chain: [{ threadId: 'parent-agent', channel: 'codex', agentId: 'coding-manager', kind: 'agent' }],
    } });
    expect(resolver.resolve({ ...partialRoute, relatedConversationIds: ['hidden-subagent', 'root'] })).toBe('root');
  });

  it('keeps the original target for legacy records with no route ancestry', () => {
    // risk: compatibility — old records without escalation metadata still open their original conversation.
    expect(resolver.resolve(record({ conversationId: 'legacy-conversation', route: undefined, relatedConversationIds: undefined }))).toBe('legacy-conversation');
  });
});
