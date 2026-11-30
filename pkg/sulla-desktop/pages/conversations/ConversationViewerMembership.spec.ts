// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationServer } from './ConversationServersData';
import { ConversationViewerMembership } from './ConversationViewerMembership';

const ME = 'user-me';
const community = (overrides: Partial<ConversationServer> = {}): ConversationServer => ({
  id: 'community', name: 'Sulla Community', visibility: 'public', ownerUserId: 'someone-else', notificationDefault: 'all', joined: false, ...overrides,
});

describe('ConversationViewerMembership', () => {
  const membership = new ConversationViewerMembership();

  it('treats the owner as joined even when Cloud says joined:false and lists no members', () => {
    // risk: access control/UX; an owner must never be asked to join their own server
    expect(membership.isJoined({ server: community({ ownerUserId: ME }), members: [], viewerUserId: ME })).toBe(true);
  });

  it('treats anyone in the member list as joined, whatever their role, even with joined:false', () => {
    // risk: access control/UX; the member list is authoritative membership evidence
    for (const role of ['owner', 'admin', 'moderator', 'member', 'guest', 'unknown-role']) {
      expect(membership.isJoined({ server: community(), members: [{ userId: ME, role }], viewerUserId: ME })).toBe(true);
    }
  });

  it('trusts Cloud\'s joined:true without a member list', () => {
    // risk: access control/UX
    expect(membership.isJoined({ server: community({ joined: true }), members: [], viewerUserId: ME })).toBe(true);
  });

  it('keeps a real non-member not joined, so they still get the Join prompt', () => {
    // risk: access control; a stranger must not be shown an unlocked composer
    expect(membership.isJoined({ server: community(), members: [{ userId: 'someone-else', role: 'owner' }], viewerUserId: ME })).toBe(false);
    // An unknown viewer never matches an empty owner or member id.
    expect(membership.isJoined({ server: community({ ownerUserId: '' }), members: [{ userId: '', role: 'member' }], viewerUserId: '' })).toBe(false);
  });

  it('counts the org directory only for organization servers', () => {
    // risk: tenant isolation; org directory membership must not imply membership of a public server
    const people = [{ userId: ME }];
    expect(membership.isJoined({ server: community({ visibility: 'organization', orgId: 'org-1' }), members: [], people, viewerUserId: ME })).toBe(true);
    expect(membership.isJoined({ server: community(), members: [], people, viewerUserId: ME })).toBe(false);
  });

  it('lists the rail servers the viewer owns or Cloud marks joined', () => {
    // risk: data accuracy; drives Discover's Joined/Open state
    const servers = [community({ id: 'owned', ownerUserId: ME }), community({ id: 'joined', joined: true }), community({ id: 'stranger' })];
    expect(membership.knownJoinedServerIds(servers, ME)).toEqual(['owned', 'joined']);
    expect(membership.knownJoinedServerIds([community({ id: 'blank-owner', ownerUserId: '' })], '')).toEqual([]);
  });

  it('marks a server joined from its loaded member list even when Cloud says joined:false', () => {
    // risk: membership; Discover offered Join to a listed member of the server
    const servers = [community({ id: 'listed-member' }), community({ id: 'not-loaded' })];
    const loaded = new Map([['listed-member', { members: [{ userId: ME, role: 'MEMBER' }] }]]);
    expect(membership.knownJoinedServerIds(servers, ME, loaded)).toEqual(['listed-member']);
    // A loaded member list that doesn't include the viewer changes nothing.
    expect(membership.knownJoinedServerIds(servers, ME, new Map([['listed-member', { members: [{ userId: 'x', role: 'owner' }] }]]))).toEqual([]);
  });
});

