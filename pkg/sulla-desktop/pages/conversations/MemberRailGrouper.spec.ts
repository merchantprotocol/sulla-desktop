// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ChannelAgent } from '@pkg/shared/conversationServerA2a';
import type { ConversationMemberRailInput, ConversationMemberRailView } from './components/ConversationMemberRail.types';
import { MemberRailGrouper } from './MemberRailGrouper';

const agent = (registrationId: string, ownerUserId: string, displayName: string, extra: Partial<ChannelAgent> = {}): ChannelAgent => ({
  registrationId, localAgentId: `${registrationId}-local`, displayName, ownerUserId,
  ownerDisplayName: `${ownerUserId} name`, deviceId: `${registrationId}-device`, deviceLabel: null, isSelfDevice: false, ...extra,
});

const input = (overrides: Partial<ConversationMemberRailInput>): ConversationMemberRailInput => ({
  layout: 'organization', serverName: 'Server', members: [], people: [], agents: [], ...overrides,
});

const summary = (view: ConversationMemberRailView) => view.groups.map(({ id, title, count }) => [id, title, count]);
const totalRows = (view: ConversationMemberRailView) => view.groups.reduce((sum, group) => sum + group.count, 0);

describe('MemberRailGrouper', () => {
  it('returns no groups for a server with 0 members and no agents', () => {
    // risk: data accuracy; an empty roster must not render zero-count sections
    const view = new MemberRailGrouper().build(input({}));

    expect(view.groups).toEqual([]);
    expect(view.serverCard?.summary).toBe('Organization · 0 members');
  });

  it('counts 300+ members exactly and windows the rows with an exact "Show N more" line', () => {
    // risk: data accuracy; large servers must not truncate counts or misreport how many rows are hidden
    const members = Array.from({ length: 1305 }, (_, index) => ({ userId: `user-${String(index).padStart(4, '0')}`, role: index === 0 ? 'owner' : 'member' }));
    const view = new MemberRailGrouper(50).build(input({ members, currentUserId: 'user-0000' }));

    expect(summary(view)).toEqual([['owner', 'Owner', 1], ['members', 'Members', 1304]]);
    const membersGroup = view.groups[1];
    expect(membersGroup.members).toHaveLength(1304);
    expect(membersGroup.visible).toHaveLength(50);
    expect(membersGroup.hiddenCount).toBe(1254);
    expect(membersGroup.moreLabel).toBe('Show 1,254 more');
    expect(view.groups[0].moreLabel).toBeUndefined();
    expect(view.serverCard?.summary).toBe('Organization · 1,305 members · you are Owner');
  });

  it('orders organization groups as the mockup does, hides empty groups and tags each row from its real role', () => {
    // risk: permissions; a member must never be shown as an admin, and unknown roles must not invent a group
    const view = new MemberRailGrouper().build(input({
      members: [
        { userId: 'g', role: 'guest' }, { userId: 'm', role: 'member' }, { userId: 'a', role: 'ADMIN' },
        { userId: 'o', role: 'owner' }, { userId: 'x', role: 'some-future-role' },
      ],
      people: [{ userId: 'a', displayName: 'Alex Kim' }, { userId: 'm', displayName: 'Maya Ross' }],
      agents: [agent('r1', 'o', 'Release Manager')],
      currentUserId: 'o',
    }));

    expect(summary(view)).toEqual([
      ['owner', 'Owner', 1], ['admins', 'Admins', 1], ['members', 'Members', 1], ['guests', 'Guests', 1],
      ['other-roles', 'Other roles', 1], ['agents', 'Agents', 1],
    ]);
    expect(view.groups.flatMap(group => group.members.map(row => [row.displayName, row.tag?.variant]))).toEqual([
      ['You', 'owner'], ['Alex Kim', 'admin'], ['Maya Ross', 'member'], ['Member', 'guest'], ['Member', undefined], ['Release Manager', 'agent'],
    ]);
    // risk: privacy; a member with no directory name shows as "Member", never as a raw user id
    const shownNames = view.groups.flatMap(group => group.members.map(row => row.displayName));
    expect(shownNames).not.toContain('g');
    expect(shownNames).not.toContain('x');
    expect(totalRows(view)).toBe(6);
  });

  it('never claims a role for a member whose server role is unrecognized', () => {
    // risk: permissions; an unknown role must not be shown as Member (or any role), yet the person is still counted once
    const members = [{ userId: 'me', role: 'some-future-role' }, { userId: 'on', role: 'billing-viewer' }, { userId: 'raw', role: '' }];
    const people = [{ userId: 'on', displayName: 'On Line', presence: 'online' as const }];
    const org = new MemberRailGrouper().build(input({ members, people, currentUserId: 'me' }));

    expect(summary(org)).toEqual([['other-roles', 'Other roles', 3]]);
    expect(org.groups[0].members.every(row => row.tag === undefined)).toBe(true);
    expect(org.serverCard?.summary).toBe('Organization · 3 members');

    const pub = new MemberRailGrouper().build(input({ layout: 'public', members, people, currentUserId: 'me' }));
    expect(summary(pub)).toEqual([['online', 'Online', 1], ['other-roles', 'Other roles', 2]]);
    expect(pub.groups.flatMap(group => group.members.map(row => row.tag))).toEqual([undefined, undefined, undefined]);
    expect(totalRows(pub)).toBe(3);
  });

  it('labels the viewer\'s own unnamed row "You" with their real role, and other unnamed people "Member"', () => {
    // risk: identity; the owner read their own row as "Member" and could not tell it was them
    const view = new MemberRailGrouper().build(input({
      layout: 'public', currentUserId: 'user-me', people: [],
      members: [{ userId: 'user-me', role: 'owner' }, { userId: 'user-other', role: 'admin' }],
    }));
    const rows = view.groups.flatMap(group => group.members);
    const self = rows.find(row => row.id === 'user-me');
    const other = rows.find(row => row.id === 'user-other');
    expect(self?.displayName).toBe('You');
    expect(self?.tag?.label).toBe('Owner');
    expect(self?.initials).not.toBe('ME');
    expect(other?.displayName).toBe('Member');
    expect(rows.some(row => row.displayName === 'user-other')).toBe(false);
  });

  it('counts a user repeated by the members route only once', () => {
    // risk: data accuracy; duplicate API rows must not inflate counts
    const view = new MemberRailGrouper().build(input({ members: [{ userId: 'u', role: 'member' }, { userId: 'u', role: 'admin' }] }));

    expect(summary(view)).toEqual([['members', 'Members', 1]]);
    expect(view.serverCard?.summary).toBe('Organization · 1 member');
  });

  it('places every public-server member in exactly one group, using presence only when it is supplied', () => {
    // risk: data accuracy; presence must never be inferred, and no member may be dropped or double-counted
    const view = new MemberRailGrouper().build(input({
      layout: 'public',
      members: [
        { userId: 'team', role: 'owner' }, { userId: 'mod', role: 'moderator' }, { userId: 'on', role: 'member' },
        { userId: 'away', role: 'guest' }, { userId: 'off', role: 'member' }, { userId: 'unknown', role: 'member' },
      ],
      people: [
        { userId: 'team', displayName: 'Team Owner', isSullaTeam: true, presence: 'online' },
        { userId: 'on', displayName: 'On Line', presence: 'online' },
        { userId: 'away', displayName: 'Away Person', presence: 'away' },
        { userId: 'off', displayName: 'Off Line', presence: 'offline' },
      ],
      agents: [agent('s1', 'someone', 'Helper')],
    }));

    expect(summary(view)).toEqual([
      ['sulla-team', 'Sulla team', 1], ['agents', 'Agents', 1], ['moderators', 'Moderators', 1],
      ['online', 'Online', 2], ['offline', 'Offline', 1], ['members', 'Members', 1],
    ]);
    expect(totalRows(view)).toBe(7);
    expect(view.serverCard).toBeUndefined();
    const offline = view.groups.find(group => group.id === 'offline');
    expect(offline?.countInHeading).toBe(false);
    expect(offline?.members[0].offline).toBe(true);
    expect(view.groups.find(group => group.id === 'online')?.members.map(row => row.subtitle)).toEqual(['Away', 'Online']);
  });

  it('labels the offline overflow line with the exact hidden count', () => {
    // risk: data accuracy; the "N offline" line must match the rows actually hidden
    const members = Array.from({ length: 4 }, (_, index) => ({ userId: `u${index}`, role: 'member' }));
    const people = members.map(member => ({ userId: member.userId, displayName: member.userId, presence: 'offline' as const }));
    const view = new MemberRailGrouper(1).build(input({ layout: 'public', members, people }));

    expect(view.groups[0].moreLabel).toBe('3 offline');
  });

  it('describes agents from the real roster: yours first, others by owner and device', () => {
    // risk: data accuracy; an agent must never be shown as acting for the wrong person
    const view = new MemberRailGrouper().build(input({
      agents: [
        agent('t1', 'other', 'Avery agent', { ownerDisplayName: 'Avery Lin', deviceLabel: 'avery-mac' }),
        agent('m1', 'me', 'Your agent'),
      ],
      currentUserId: 'me',
    }));

    expect(view.groups[0].members.map(row => [row.displayName, row.agentKind, row.subtitle])).toEqual([
      ['Your agent', '', 'Acts for you'],
      ['Avery agent', 'theirs', 'Acts for Avery Lin · avery-mac'],
    ]);
  });

  it('shows the guest notice only when the current user really is a guest', () => {
    // risk: permissions; members must not be told they are guests
    const members = [{ userId: 'me', role: 'guest' }, { userId: 'them', role: 'admin' }];
    expect(new MemberRailGrouper().build(input({ serverName: 'Northwind', members, currentUserId: 'me' })).guestServerName).toBe('Northwind');
    expect(new MemberRailGrouper().build(input({ serverName: 'Northwind', members, currentUserId: 'them' })).guestServerName).toBeUndefined();
  });

  it('says a guest\'s agent cannot post only when the caller supplies a blocking policy', () => {
    // risk: permissions; the rail must not claim agents are blocked (or allowed) without a real policy
    const members = [{ userId: 'me', role: 'guest' }, { userId: 'them', role: 'admin' }];
    const build = (guestAgentPosting?: 'allowed' | 'blocked', currentUserId = 'me') =>
      new MemberRailGrouper().build(input({ serverName: 'Northwind', members, currentUserId, guestAgentPosting }));

    expect(build().guestAgentsBlocked).toBeUndefined();
    expect(build('allowed').guestAgentsBlocked).toBeUndefined();
    expect(build('blocked').guestAgentsBlocked).toBe(true);
    expect(build('blocked', 'them').guestAgentsBlocked).toBeUndefined();
  });
});
