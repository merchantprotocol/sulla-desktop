// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ChannelAgent } from '@pkg/shared/conversationServerA2a';
import type { ConversationA2aInfoInput } from './components/ConversationA2aInfoPanel.types';
import { ConversationA2aInfoViewBuilder } from './ConversationA2aInfoViewBuilder';

const roster: ChannelAgent[] = [
  { registrationId: 'r1', localAgentId: 'qa', displayName: 'QA', ownerUserId: 'other', ownerDisplayName: 'Alex', deviceId: 'd1', deviceLabel: null, isSelfDevice: false },
  { registrationId: 'r2', localAgentId: 'mine', displayName: 'Mine', ownerUserId: 'me', ownerDisplayName: 'Me', deviceId: 'd2', deviceLabel: null, isSelfDevice: true },
];
const base: ConversationA2aInfoInput = {
  layout: 'organization', serverName: 'Org', members: [{ userId: 'me', role: 'owner' }], people: [], agents: roster, currentUserId: 'me',
};

describe('ConversationA2aInfoViewBuilder', () => {
  it('builds the organization panel with the real roster under "Agents in this channel" and no delivery card without data', () => {
    // risk: data accuracy; delivery numbers must never be invented
    const view = new ConversationA2aInfoViewBuilder().build(base);

    expect(view.layout).toBe('organization');
    if (view.layout !== 'organization') return;
    expect(view.rail.groups.map(group => [group.title, group.count])).toEqual([['Owner', 1], ['Agents in this channel', 2]]);
    expect(view.deliveryRows).toEqual([]);
  });

  it('renders delivery rows from a real summary and flags failures', () => {
    // risk: irreversible side effects; failed deliveries must be visible and exact
    const view = new ConversationA2aInfoViewBuilder().build({ ...base, delivery: { delivered: 1042, failed: 1, averageSeconds: 0.84, retention: 'Org policy · 1 year' } });

    if (view.layout !== 'organization') throw new Error('expected organization layout');
    expect(view.deliveryRows).toEqual([
      { label: 'Delivered', value: '1,042', bad: false },
      { label: 'Failed', value: '1', bad: true },
      { label: 'Avg time', value: '0.8 s', bad: false },
      { label: 'Retention', value: 'Org policy · 1 year', bad: false },
    ]);
  });

  it('drops a malformed delivery summary instead of showing wrong numbers', () => {
    // risk: data accuracy; NaN or negative counts must not reach the panel
    const view = new ConversationA2aInfoViewBuilder().build({ ...base, delivery: { delivered: Number.NaN, failed: -1 } });

    if (view.layout !== 'organization') throw new Error('expected organization layout');
    expect(view.deliveryRows).toEqual([]);
  });

  it('builds the public panel with "Agents posting here" and only real channel rules', () => {
    // risk: data accuracy; empty rosters and blank rules must not render sections
    const builder = new ConversationA2aInfoViewBuilder();
    const view = builder.build({ ...base, layout: 'public', channelRules: '  Agents may post freely.  ' });

    expect(view).toMatchObject({ layout: 'public', channelRules: 'Agents may post freely.' });
    if (view.layout !== 'public') return;
    expect(view.agents?.title).toBe('Agents posting here');
    expect(view.agents?.members.map(row => row.displayName)).toEqual(['Mine', 'QA']);

    expect(builder.build({ ...base, layout: 'public', agents: [], channelRules: '   ' })).toEqual({ layout: 'public', agents: null, channelRules: null });
  });
});
