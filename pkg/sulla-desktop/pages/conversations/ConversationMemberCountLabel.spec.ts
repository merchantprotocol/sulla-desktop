// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationMemberCountLabel } from './ConversationMemberCountLabel';
import type { ConversationServer } from './ConversationServersData';
import type { ConversationServersState } from './ConversationServersController';
import { ConversationServerViewBuilder } from './ConversationServerViewBuilder';

const server: ConversationServer = { id: 's', name: 'Community', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };
const state = (overrides: Partial<ConversationServersState> = {}): ConversationServersState => ({
  organizations: [], servers: [server], selectedServerId: 's', selectedChannelId: '', channels: [], members: [], people: [], unreadByChannel: {}, agents: [],
  loading: false, error: '', notice: '', creatingServer: false, createServerError: '', creatingChannel: false, createChannelError: '', ...overrides,
});
const options = { canManage: false, currentUserId: 'me', relay: 'unknown' as const, footer: null, ui: { notifyMenuChannelId: '', serverSettingsOpen: false } };

describe('ConversationMemberCountLabel', () => {
  const label = new ConversationMemberCountLabel();

  it('uses the singular for exactly one member', () => {
    // risk: data accuracy; the server header read "1 members"
    expect(label.format(1)).toBe('1 member');
  });

  it('uses the plural with grouped digits for more than one member', () => {
    // risk: data accuracy; large public servers must read naturally
    expect(label.format(2)).toBe('2 members');
    expect(label.format(1204)).toBe('1,204 members');
  });

  it('shows nothing for unknown, zero, negative or fractional counts', () => {
    // risk: data accuracy; never invent or print a nonsense count
    expect([undefined, 0, -3, 1.5, Number.NaN].map(count => label.format(count))).toEqual([null, null, null, null, null]);
  });

  it('feeds the channel sidebar header from the real server members', () => {
    // risk: data accuracy; the header label must follow the live member list through the view builder
    const builder = new ConversationServerViewBuilder();
    const one = builder.sidebar(state({ members: [{ userId: 'me', role: 'owner' }] }), server, options);
    const two = builder.sidebar(state({ members: [{ userId: 'me', role: 'owner' }, { userId: 'a', role: 'member' }] }), server, options);
    const none = builder.sidebar(state(), server, options);
    expect([one.server.memberCountLabel, two.server.memberCountLabel, none.server.memberCountLabel]).toEqual(['1 member', '2 members', undefined]);
  });
});
