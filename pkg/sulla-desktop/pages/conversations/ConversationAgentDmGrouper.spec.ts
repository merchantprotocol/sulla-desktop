// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationAgentDmEntry } from '../../shared/conversationAgentDmViewContract';
import type { AgentDmParticipant } from '../../shared/conversationServerA2a';
import { ConversationAgentDmGrouper } from './ConversationAgentDmGrouper';

const agent = (id: string, name: string, owner: string): AgentDmParticipant => ({
  registrationId: id, displayName: name, ownerUserId: `user-${ owner }`, ownerDisplayName: owner, deviceId: `device-${ id }`, deviceLabel: null,
});
const scout = agent('reg-scout', 'Scout', 'Ann');
const ledger = agent('reg-ledger', 'Ledger', 'Bo');
const dm = (dmId: string, scopeType: 'org' | 'server', scopeId: string, scopeName: string | null, agents = [scout, ledger]): ConversationAgentDmEntry => ({
  dmId, scopeType, scopeId, scopeName, agents, latestSeq: 1,
});
const directory = {
  servers: [{ id: 'srv-guild', name: 'Design Guild' }],
  organizations: [{ orgId: 'org-acme', name: 'Acme' }],
};

describe('ConversationAgentDmGrouper', () => {
  it('lists the same agent pair once per org/server it talks through, under each scope', () => {
    // risk: data accuracy + tenant isolation; a DM must sit under the org/server it came through, never merged across scopes
    const groups = new ConversationAgentDmGrouper().group([
      dm('dm-acme', 'org', 'org-acme', 'Acme Inc (cloud)'),
      dm('dm-guild', 'server', 'srv-guild', 'Design Guild'),
    ], directory);

    expect(groups.map(group => ({ key: group.key, name: group.name, dms: group.dms.map(entry => entry.dmId) }))).toEqual([
      { key: 'org:org-acme', name: 'Acme', dms: ['dm-acme'] },
      { key: 'server:srv-guild', name: 'Design Guild', dms: ['dm-guild'] },
    ]);
  });

  it('never mixes an org and a server that share an id', () => {
    // risk: tenant isolation; scopeType is part of the key
    const groups = new ConversationAgentDmGrouper().group([
      dm('dm-org', 'org', 'same-id', 'Org Same'),
      dm('dm-server', 'server', 'same-id', 'Server Same'),
    ], { servers: [], organizations: [] });

    expect(groups.map(group => [group.key, group.dms.map(entry => entry.dmId)])).toEqual([
      ['org:same-id', ['dm-org']],
      ['server:same-id', ['dm-server']],
    ]);
  });

  it('shows a scope that is not on the rail as its own group named by Cloud, after the known ones', () => {
    // risk: data accuracy; a DM from an org/server Conversations does not list must still be visible and named
    const groups = new ConversationAgentDmGrouper().group([
      dm('dm-elsewhere', 'server', 'srv-unlisted', 'Night Shift'),
      dm('dm-acme', 'org', 'org-acme', null),
      dm('dm-legacy', 'org', 'org-old', null),
    ], directory);

    expect(groups.map(group => [group.name, group.known])).toEqual([
      ['Acme', true],
      ['Night Shift', false],
      ['Unnamed organization', false],
    ]);
  });

  it('places a repeated dmId once', () => {
    // risk: data accuracy; one DM is one entry even if Cloud repeats it
    const groups = new ConversationAgentDmGrouper().group([
      dm('dm-acme', 'org', 'org-acme', 'Acme'),
      dm('dm-acme', 'server', 'srv-guild', 'Design Guild'),
    ], directory);

    expect(groups.flatMap(group => group.dms.map(entry => `${ group.key }/${ entry.dmId }`))).toEqual(['org:org-acme/dm-acme']);
  });
});
