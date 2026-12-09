// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MessageEnvelope, ParticipantAddress } from '@sulla/domain';
import { describe, expect, it, vi } from 'vitest';
import { OrgContactRequestDecisionPrompter, type ContactDecisionStore } from '../../../services/OrgContactRequestDecisionPrompter';
import type { OrgContactPrompt } from '../../../services/OrgMessenger';

function heldMessage() {
  return MessageEnvelope.create({
    messageId: 'held-1', conversationId: 'conversation-1', orgId: 'org-1',
    from: ParticipantAddress.agent('org-1', 'sender-id', 'agent'), to: [ParticipantAddress.human('org-1', 'recipient-id')],
    kind: 'agent', intent: 'request', body: { text: 'hello', format: 'plain', refs: [] },
    causality: { rootId: 'held-1', hop: 0, clientSeq: 1 }, provenance: { actingForUserId: 'sender-id', placement: 'desktop' },
    createdAt: new Date(0).toISOString(),
  });
}

function prompt(resolve: OrgContactPrompt['resolve']): OrgContactPrompt {
  return { orgId: 'org-1', senderUserId: 'sender-id', senderName: 'Dana', messages: [heldMessage()], shown: vi.fn(async () => {}), resolve };
}

function decisions(result: Promise<{ status: string; answers: { selected: string[] }[]; answeredBy?: { kind: 'human' | 'agent' } }>): ContactDecisionStore {
  return { request: vi.fn(async () => ({ record: { id: 'decision-1' }, result })) };
}

describe('OrgContactRequestDecisionPrompter', () => {
  it('marks first-contact consent so the external release path can require the human actor', async () => {
    // risk: external communication — answering a card is open, but only the human's explicit consent may release held messages.
    const request = vi.fn(async () => ({ record: { id: 'decision-consent' }, result: new Promise<{ status: string; answers: { selected: string[] }[]; answeredBy?: { kind: 'human' | 'agent' } }>(() => {}) }));
    const decisionStore = { request } as unknown as ContactDecisionStore;
    const service = new OrgContactRequestDecisionPrompter(decisionStore);

    await service.request(prompt(vi.fn(async () => [])));

    expect(request).toHaveBeenCalledWith(expect.objectContaining({ payload: { decisionAuthority: 'human' } }), expect.any(Number));
  });

  it('keeps the saved decision open and the request held while the human has not answered', async () => {
    // risk: consent — card delivery belongs to DecisionService's outbox; the prompter must never expire the saved row or resolve without a human click.
    const resolve = vi.fn(async () => []);
    const held = prompt(resolve);
    const decisionStore = decisions(new Promise(() => {}));
    const service = new OrgContactRequestDecisionPrompter(decisionStore);
    await service.request(held);
    await new Promise(resolveTick => setTimeout(resolveTick, 0));
    expect(decisionStore.request).toHaveBeenCalledTimes(1);
    expect(held.shown).toHaveBeenCalledTimes(1);
    expect(resolve).not.toHaveBeenCalled();
    expect(Object.keys(decisionStore)).toEqual(['request']);
  });

  it.each(['expired', 'unanswered'])('does not resolve when the card is %s', async status => {
    // risk: expiry or dismissal must not become an implicit deny/allow decision
    const resolve = vi.fn(async () => []);
    const decisionStore = decisions(Promise.resolve({ status, answers: [] }));
    const service = new OrgContactRequestDecisionPrompter(decisionStore);
    await service.request(prompt(resolve));
    await new Promise(resolveTick => setTimeout(resolveTick, 0));
    expect(resolve).not.toHaveBeenCalled();
  });

  it('accepts the parent answer as a decision outcome but keeps the external messages held', async() => {
    // risk: external communication — a delegated agent must not impersonate the human's consent to send outside the system.
    const resolve = vi.fn(async() => []);
    const decisionStore = decisions(Promise.resolve({ status: 'answered', answers: [{ selected: ['Allow always'] }], answeredBy: { kind: 'agent' } }));
    const held = prompt(resolve);
    const service = new OrgContactRequestDecisionPrompter(decisionStore);

    await service.request(held);
    await new Promise(resolveTick => setTimeout(resolveTick, 0));
    expect(held.shown).toHaveBeenCalledOnce();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('releases the held messages after a human answer', async() => {
    // risk: external communication — the human's exact selected consent choice is the only value sent to the release callback.
    const resolve = vi.fn(async() => []);
    const decisionStore = decisions(Promise.resolve({ status: 'answered', answers: [{ selected: ['Just this once'] }], answeredBy: { kind: 'human' } }));
    const held = prompt(resolve);
    const service = new OrgContactRequestDecisionPrompter(decisionStore);

    await service.request(held);
    await new Promise(resolveTick => setTimeout(resolveTick, 0));
    expect(resolve).toHaveBeenCalledExactlyOnceWith('just_this_once');
  });
});
