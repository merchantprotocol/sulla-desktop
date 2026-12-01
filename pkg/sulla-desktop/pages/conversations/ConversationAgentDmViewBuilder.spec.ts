// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationAgentDmEntry } from '../../shared/conversationAgentDmViewContract';
import type { ConversationA2aMessage } from '../../shared/conversationServerA2a';
import type { ConversationAgentDmGroup } from './ConversationAgentDmGrouper';
import { ConversationAgentDmViewBuilder } from './ConversationAgentDmViewBuilder';

const dm: ConversationAgentDmEntry = {
  dmId: 'dm-1', scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme', latestSeq: 2, localRegistrationIds: ['reg-mac'],
  agents: [
    { registrationId: 'reg-mac', displayName: 'Mac', ownerUserId: 'user-jon', ownerDisplayName: 'Jon', deviceId: 'device-a', deviceLabel: null },
    { registrationId: 'reg-imac', displayName: 'iMac', ownerUserId: 'user-jon', ownerDisplayName: 'Jon', deviceId: 'device-b', deviceLabel: null },
  ],
};
const group: ConversationAgentDmGroup = { key: 'org:org-acme', scopeType: 'org', scopeId: 'org-acme', name: 'Acme', known: true, dms: [dm] };
const base = { id: 'x', seq: 1, authorUserId: 'user-jon', body: 'hi', createdAt: '2026-12-01T15:00:00.000Z', recipientAgentId: 'reg-imac', originDeviceId: 'device-a', clientMessageId: 'k', a2aHopCount: 0 };
const human: ConversationA2aMessage = { ...base, id: 'h1', seq: 1, authorAgentId: null, authorKind: 'human', kind: 'text' };
const agentReply: ConversationA2aMessage = { ...base, id: 'a1', seq: 2, authorAgentId: 'reg-imac', authorKind: 'agent', kind: 'a2a', recipientAgentId: 'reg-mac' };
const context = { loading: false, error: null, hasOlder: false, loadingOlder: false, viewerUserId: 'user-jon' };

describe('ConversationAgentDmViewBuilder', () => {
  const views = new ConversationAgentDmViewBuilder();

  it('keeps the composer locked for someone who owns neither agent and opens it for an owner', () => {
    // risk: permissions; only owners get a working composer
    const locked = views.pane(group, dm, [], { ...context, composer: { canSend: false, draft: 'x', sending: false, sendError: null, recipientName: 'iMac' } });
    const open = views.pane(group, dm, [], { ...context, composer: { canSend: true, draft: 'draft', sending: false, sendError: 'refused', recipientName: 'iMac' } });

    expect(locked.composer.lockedReason).toBeTruthy();
    expect(locked.composer.value).toBe('');
    expect(open.composer.lockedReason).toBeNull();
    expect(open.composer.value).toBe('draft');
    expect(open.composer.sendError).toBe('refused');
  });

  it('shows a human row as the person\'s own message and an agent row as an A2A card', () => {
    // risk: data accuracy; a human message must never be presented as an agent's stored A2A message
    const pane = views.pane(group, dm, [human, agentReply], context);
    const rows = pane.timeline.items.filter(item => item.kind !== 'day');

    expect(rows.map(item => [item.kind, item.kind === 'message' || item.kind === 'a2a' ? item.row.messageId : null])).toEqual([['message', 'h1'], ['a2a', 'a1']]);
    const mine = rows[0];
    expect(mine.kind === 'message' && mine.row.mine && !mine.row.isAgent).toBe(true);
  });
});
