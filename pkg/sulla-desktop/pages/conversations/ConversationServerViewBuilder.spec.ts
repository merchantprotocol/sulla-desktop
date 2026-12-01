// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationMemberNames } from './ConversationMemberNames';
import type { ConversationChannel, ConversationServer } from './ConversationServersData';
import type { ConversationServersState } from './ConversationServersController';
import { ConversationServerViewBuilder } from './ConversationServerViewBuilder';

const ID = '2d8c598a-3ddd-4b1e-9c41-59a39679ad58';
const server: ConversationServer = { id: 's', name: 'Community', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };
const channel = (id: string, extra: Partial<ConversationChannel> = {}): ConversationChannel => ({ id, serverId: 's', name: id, kind: 'text', private: false, notificationLevel: 'all', ...extra });
const state = (overrides: Partial<ConversationServersState> = {}): ConversationServersState => ({
  organizations: [], servers: [server], selectedServerId: 's', selectedChannelId: 'general', channels: [channel('general')], members: [], people: [], unreadByChannel: {}, agents: [],
  loading: false, error: '', notice: '', creatingServer: false, createServerError: '', creatingChannel: false, createChannelError: '', ...overrides,
});

describe('ConversationServerViewBuilder', () => {
  const builder = new ConversationServerViewBuilder();

  it('keeps support and unknown channel kinds visible as text channels', () => {
    // risk: data integrity; Cloud kinds the Desktop union doesn't know must never be dropped
    const unusual = [channel('help', { kind: 'support' as ConversationChannel['kind'] }), channel('room', { kind: 'forum' as ConversationChannel['kind'] })];
    const sidebar = builder.sidebar(state({ channels: unusual }), server, { canManage: false, currentUserId: 'me', relay: 'unknown', footer: null, ui: { notifyMenuChannelId: '', serverSettingsOpen: false } });
    expect(sidebar.channels.map(item => [item.name, item.kind])).toEqual([['help', 'text'], ['room', 'text']]);
  });

  it('shows unread badges by notification level: none for Nothing, mentions only for @mentions', () => {
    // risk: notification accuracy; a muted channel must never show a badge
    const unread = { quiet: { unreadCount: 4, mentionCount: 1 }, loud: { unreadCount: 4, mentionCount: 1 }, mentions: { unreadCount: 4, mentionCount: 0 } };
    const rows = [channel('quiet', { notificationLevel: 'nothing' }), channel('loud'), channel('mentions', { notificationLevel: 'mentions' })];
    const current = state({ channels: rows, unreadByChannel: unread });
    expect(rows.map(row => builder.channelCounts(current, row))).toEqual([{}, { unreadCount: 4, mentionCount: 1 }, {}]);
  });

  it('gives only owners and admins the server-default settings', () => {
    // risk: permissions; Workers refuses the server default for members
    const options = { currentUserId: 'me', relay: 'connected' as const, footer: null, ui: { notifyMenuChannelId: '', serverSettingsOpen: false } };
    expect(builder.sidebar(state(), server, { ...options, canManage: false }).server.defaultNotificationLevel).toBeUndefined();
    expect(builder.sidebar(state(), server, { ...options, canManage: true }).server.defaultNotificationLevel).toBe('all');
  });

  it('shows the verified badge only for a public server Cloud marks official', () => {
    // risk: data accuracy/trust; a verified badge must come only from Cloud's staff registry, never be guessed
    const options = { canManage: false, currentUserId: 'me', relay: 'unknown' as const, footer: null, ui: { notifyMenuChannelId: '', serverSettingsOpen: false } };
    const verified = (target: ConversationServer) => builder.sidebar(state({ servers: [target] }), target, options).server.verified;
    expect(verified({ ...server, discoverMetadata: { official: true } })).toBe(true);
    expect(verified(server)).toBeUndefined();
    expect(verified({ ...server, discoverMetadata: {} })).toBeUndefined();
    expect(verified({ ...server, discoverMetadata: { official: 'yes' as unknown as boolean } })).toBeUndefined();
    expect(verified({ ...server, visibility: 'organization', orgId: 'org-1', discoverMetadata: { official: true } })).toBeUndefined();
  });

  it('never shows a raw user id as a member name', () => {
    // risk: privacy/data accuracy; ids leaked into the member rail and footer before this rewrite
    const current = state({ members: [{ userId: ID, role: 'member' }, { userId: 'named', role: 'member' }], people: [{ userId: 'named', displayName: 'Ada Lovelace' }] });
    const names = builder.names(current, [{ userId: ID, displayName: ID }]);
    const side = builder.side(current, server, current.channels[0], names, 'viewer');
    expect(side.kind).toBe('members');
    const rendered = JSON.stringify(side.view);
    expect(rendered).not.toContain(`"displayName":"${ ID }"`);
    expect(rendered).toContain('Ada Lovelace');
    expect(rendered).toContain('"displayName":"Member"');
  });

  it('lists a private channel\'s own members, and excludes the creator from the add-members options', () => {
    // risk: privacy; private channels show only who can see them, and Workers adds the creator itself
    const current = state({ members: [{ userId: 'owner', role: 'owner' }, { userId: 'a', role: 'member' }, { userId: 'b', role: 'member' }], people: [{ userId: 'a', displayName: 'Ada' }, { userId: 'b', displayName: 'Bea' }] });
    const secret = channel('secret', { private: true, memberUserIds: ['owner', 'a'] });
    expect(builder.visibleMembers(current, server, secret).map(member => member.userId)).toEqual(['owner', 'a']);
    const names = builder.names(current, []);
    expect(builder.channelMemberOptions(current, server, names, 'owner').map(option => option.name)).toEqual(['Ada', 'Bea']);
  });

  it('offers @mentions only for people with a real name', () => {
    // risk: data accuracy; picking "Member" would insert an ambiguous mention
    const current = state({ members: [{ userId: 'a', role: 'member' }, { userId: ID, role: 'member' }], people: [{ userId: 'a', displayName: 'Ada' }] });
    expect(builder.mentionCandidates(current, server, current.channels[0], builder.names(current, []), 'viewer')).toEqual([{ id: 'a', name: 'Ada', kind: 'human' }]);
  });

  it('does not offer the channel\'s agents as @mentions, because Cloud drops agent mention tokens', () => {
    // risk: dead control; Workers keeps only user-id mentions, so an @agent pick would promise an action that never happens
    const agent = { registrationId: 'reg-1', localAgentId: 'local-1', displayName: 'Research agent', ownerUserId: 'a', ownerDisplayName: 'Ada', deviceId: 'd1', deviceLabel: null, isSelfDevice: false };
    const a2a = channel('agents', { kind: 'a2a' });
    const current = state({ channels: [a2a], selectedChannelId: 'agents', members: [{ userId: 'a', role: 'member' }], people: [{ userId: 'a', displayName: 'Ada' }], agents: [agent] });
    const candidates = builder.mentionCandidates(current, server, a2a, builder.names(current, []), 'viewer');
    expect(candidates.map(candidate => candidate.kind)).toEqual(['human']);
  });

  it('shows the Server profile section only to owners and admins who can edit it, with Cloud\'s real values', () => {
    // risk: permissions; members must not see a profile editor entry, and the summary never invents settings
    const profiled = { ...server, discovery: 'listed' as const, category: 'developers' as const, agentPolicy: 'mention' as const, a2aEnabled: true };
    const options = { currentUserId: 'me', relay: 'connected' as const, footer: null, ui: { notifyMenuChannelId: '', serverSettingsOpen: true } };
    expect(builder.sidebar(state(), profiled, { ...options, canManage: false, canEditProfile: true }).serverProfile).toBeNull();
    expect(builder.sidebar(state(), profiled, { ...options, canManage: true, canEditProfile: false }).serverProfile).toBeNull();
    expect(builder.sidebar(state(), profiled, { ...options, canManage: true, canEditProfile: true }).serverProfile).toEqual({
      lines: ['Listed in Discover · Developers', 'Agents: When @mentioned', '#agents-a2a on'],
    });
    expect(builder.sidebar(state(), server, { ...options, canManage: true, canEditProfile: true }).serverProfile).toEqual({ lines: ['Not set'] });
  });

  it('puts the A2A info panel beside an agent-to-agent channel', () => {
    // risk: navigation; agent channels show who posts there, not a generic member list
    const a2a = channel('agents', { kind: 'a2a' });
    expect(builder.side(state(), server, a2a, new ConversationMemberNames(), 'viewer').kind).toBe('a2a');
  });
});
