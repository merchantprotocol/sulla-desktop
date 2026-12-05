// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { DirectoryPersonNormalizer } from './DirectoryPersonNormalizer';
import { ConversationMemberNames } from './ConversationMemberNames';

describe('DirectoryPersonNormalizer', () => {
  const normalizer = new DirectoryPersonNormalizer();

  it('maps the production snake_case directory row, with agent_host_active 1 and 0, to agentHostOnline', () => {
    // risk: data accuracy; a lost agent flag hides a member's agent line
    const online = normalizer.normalize({ id: 'u-1', name: 'Grace Hopper', agent_host_active: 1 });
    const offline = normalizer.normalize({ id: 'u-2', name: 'Alan Turing', agent_host_active: 0 });
    expect(online).toMatchObject({ userId: 'u-1', displayName: 'Grace Hopper', agentHostOnline: true });
    expect(offline).toMatchObject({ userId: 'u-2', displayName: 'Alan Turing', agentHostOnline: false });
  });

  it('accepts boolean agent_host_active and keeps already-camelCase fields', () => {
    // risk: data accuracy; newer hosts send camelCase and must not lose fields
    const row = normalizer.normalize({ userId: 'u-3', displayName: 'Ada', agent_host_active: true, presence: 'busy', agentName: 'Ada agent' });
    expect(row).toMatchObject({ userId: 'u-3', displayName: 'Ada', agentHostOnline: true, presence: 'busy', agentName: 'Ada agent' });
  });

  it('prefers camelCase agentHostOnline over agent_host_active when both exist', () => {
    // risk: data accuracy; the newer explicit field wins
    expect(normalizer.normalize({ id: 'u-4', name: 'Sam', agentHostOnline: false, agent_host_active: 1 }).agentHostOnline).toBe(false);
  });

  it('leaves agentHostOnline unset when the directory reports no agent flag', () => {
    // risk: data accuracy; no flag must not be read as offline
    const row = normalizer.normalize({ id: 'u-5', name: 'Lee' });
    expect(row).not.toHaveProperty('agentHostOnline');
    expect(row.userId).toBe('u-5');
  });

  it('merges owner, admin and member roles by userId', () => {
    // risk: permissions; the role pill must match the membership record for that person
    const people = normalizer.withRoles(
      [{ id: 'u-1', name: 'Ada' }, { id: 'u-2', name: 'Grace' }, { id: 'u-3', name: 'Alan' }],
      [{ userId: 'u-1', role: 'owner' }, { userId: 'u-2', role: 'admin' }, { userId: 'u-3', role: 'member' }],
    );
    expect(people.map(person => person.role)).toEqual(['owner', 'admin', 'member']);
  });

  it('gives no role when the memberships read failed or is empty, so no wrong Member pill shows', () => {
    // risk: data accuracy; a failed role read must not show every person as Member
    const people = normalizer.withRoles([{ id: 'u-1', name: 'Ada' }], []);
    expect(people[0]).not.toHaveProperty('role');
  });

  it('drops an unknown role value instead of showing it', () => {
    // risk: permissions; only the three known roles may render
    const people = normalizer.withRoles([{ id: 'u-1', name: 'Ada' }], [{ userId: 'u-1', role: 'superuser' }]);
    expect(people[0]).not.toHaveProperty('role');
  });

  it('prefers a usable directory name, then the exact membership name, and never a raw id or email', () => {
    // risk: privacy/data accuracy; blank, id-shaped, and email-like values must not become conversation labels
    const uuid = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const authId = 'user_01h8m2t4x6p9k3q7v5n0b8c1d2';
    const people = normalizer.withRoles([
      { userId: 'u-directory', displayName: ' Canonical Directory Name ' },
      { userId: 'u-blank', displayName: '   ' },
      { userId: 'u-exact', displayName: 'u-exact' },
      { userId: uuid, displayName: uuid },
      { userId: authId, displayName: authId },
      { userId: 'u-hex', displayName: '0123456789abcdef' },
      { userId: 'u-email', displayName: '', email: 'private@example.org' },
    ], [
      { userId: 'u-directory', role: 'member', name: 'Different Membership Name' },
      { userId: 'u-blank', role: 'admin', name: ' Grace Hopper ' },
      { userId: 'u-exact-other', name: 'Must not match by a similar id' },
      { userId: uuid, name: '李小龍' },
      { userId: authId, name: 'Zoë 東京' },
      { userId: 'u-email', name: 'private@example.org' },
      { userId: 'u-grace-copy', name: 'Grace Hopper' },
      { userId: 'u-missing', name: 'Membership-only person', role: 'member' },
    ]);
    const names = new ConversationMemberNames().add(people);

    expect(names.nameOf('u-directory')).toBe('Canonical Directory Name');
    expect(names.nameOf('u-blank')).toBe('Grace Hopper');
    expect(names.nameOf('u-exact')).toBe('Member');
    expect(names.nameOf(uuid)).toBe('李小龍');
    expect(names.nameOf(authId)).toBe('Zoë 東京');
    expect(names.nameOf('u-hex')).toBe('Member');
    expect(names.nameOf('u-email')).toBe('Member');
    expect(names.nameOf('u-grace-copy')).toBe('Grace Hopper');
    expect(names.nameOf('u-missing')).toBe('Membership-only person');
    expect(people.find(person => person.userId === 'u-missing')).toMatchObject({ displayName: 'Membership-only person', role: 'member' });
  });
});
