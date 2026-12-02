// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationAgentDmEntry } from '../../shared/conversationAgentDmViewContract';
import type { AgentDmParticipant, ConversationA2aMessage } from '../../shared/conversationServerA2a';
import { ConversationAgentDmComposerPolicy } from './ConversationAgentDmComposerPolicy';

const agent = (registrationId: string, ownerUserId: string): AgentDmParticipant => ({
  registrationId, displayName: registrationId, ownerUserId, ownerDisplayName: ownerUserId, deviceId: `device-${ registrationId }`, deviceLabel: null,
});
const dm = (localRegistrationIds: string[], owners: [string, string] = ['user-jon', 'user-jon']): ConversationAgentDmEntry => ({
  dmId: 'dm-1', scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme', agents: [agent('reg-mac', owners[0]), agent('reg-imac', owners[1])], localRegistrationIds, latestSeq: 3,
});
const row = (seq: number, authorAgentId: string | null): ConversationA2aMessage => ({
  id: `m${ seq }`, seq, authorUserId: 'user-jon', authorAgentId, kind: authorAgentId ? 'a2a' : 'text', body: 'b', createdAt: '2026-12-01T15:00:00.000Z',
  recipientAgentId: 'reg-mac', originDeviceId: 'device-x', clientMessageId: `k${ seq }`, a2aHopCount: 0, authorKind: authorAgentId ? 'agent' : 'human',
});

describe('ConversationAgentDmComposerPolicy', () => {
  const policy = new ConversationAgentDmComposerPolicy();

  it('opens the composer only for a user who owns at least one participant', () => {
    // risk: permissions; people who own neither agent may read along but never post
    expect(policy.canSend(dm([], ['user-jon', 'user-ann']), 'user-jon')).toBe(true);
    expect(policy.canSend(dm([], ['user-ann', 'user-bo']), 'user-jon')).toBe(false);
    expect(policy.canSend(dm([], ['user-jon', 'user-ann']), null)).toBe(false);
  });

  it('sends to the participant not registered on this device', () => {
    // risk: data accuracy; a message typed on the MacBook goes to the iMac agent, not back to itself
    expect(policy.recipient(dm(['reg-mac']), [row(1, 'reg-imac')], 'user-jon')?.registrationId).toBe('reg-imac');
    expect(policy.recipient(dm(['reg-imac']), [row(1, 'reg-imac')], 'user-jon')?.registrationId).toBe('reg-mac');
  });

  it('with both or neither participant local, sends to the one that did not author the latest agent message', () => {
    // risk: data accuracy; the reply goes to the agent that is waiting on the conversation
    const messages = [row(1, 'reg-mac'), row(2, 'reg-imac'), row(3, null)];
    expect(policy.recipient(dm(['reg-mac', 'reg-imac']), messages, 'user-jon')?.registrationId).toBe('reg-mac');
    expect(policy.recipient(dm([]), messages, 'user-jon')?.registrationId).toBe('reg-mac');
    expect(policy.recipient(dm([]), [row(5, 'reg-mac'), row(4, 'reg-imac')], 'user-jon')?.registrationId).toBe('reg-imac');
  });

  it('with no agent message yet and neither side local, sends to the side the user does not own', () => {
    // risk: permissions; Cloud refuses a human message to their own agent when they own only one side
    expect(policy.recipient(dm([], ['user-jon', 'user-ann']), [], 'user-jon')?.registrationId).toBe('reg-imac');
    expect(policy.recipient(dm([], ['user-ann', 'user-jon']), [], 'user-jon')?.registrationId).toBe('reg-mac');
  });
});
