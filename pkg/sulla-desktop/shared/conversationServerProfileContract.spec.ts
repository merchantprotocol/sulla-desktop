// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerProfileRules } from './conversationServerProfileContract';

const rules = new ConversationServerProfileRules();
const publicCreate = { name: ' Recipes ', visibility: 'public', description: ' Swap recipes ', category: 'automation', discovery: 'listed', agentPolicy: 'mention', a2aEnabled: true };

describe('ConversationServerProfileRules.parseCreate (IPC create boundary)', () => {
  it('passes exactly the trimmed public profile fields Cloud accepts', () => {
    // risk: data accuracy; what reaches Cloud must equal what the owner chose, trimmed like Cloud stores it
    expect(rules.parseCreate(publicCreate)).toEqual({
      name: 'Recipes', visibility: 'public', description: 'Swap recipes', category: 'automation', discovery: 'listed', agentPolicy: 'mention', a2aEnabled: true,
    });
  });

  it('refuses injected fields, an orgId on a public server, wrong enums and non-boolean a2a', () => {
    // risk: permissions; a compromised renderer must not smuggle ownerUserId/orgId or unsupported values to Cloud
    expect(rules.parseCreate({ ...publicCreate, ownerUserId: 'someone-else' })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, orgId: 'org-1' })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, discovery: 'unlisted' })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, category: 'local' })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, agentPolicy: 'always' })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, a2aEnabled: 'true' })).toBeNull();
    expect(rules.parseCreate([publicCreate])).toBeNull();
  });

  it('enforces Cloud limits: 80-character names, 280 code-point descriptions, and listing needs description plus category', () => {
    // risk: data integrity; Desktop must not accept what Cloud will refuse (old Desktop allowed 100-char names)
    expect(rules.parseCreate({ ...publicCreate, name: 'x'.repeat(81) })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, name: 'x'.repeat(80) })).not.toBeNull();
    expect(rules.parseCreate({ ...publicCreate, description: '🥘'.repeat(280) })).not.toBeNull();
    expect(rules.parseCreate({ ...publicCreate, description: '🥘'.repeat(281) })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, description: '   ' })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, category: null })).toBeNull();
    expect(rules.parseCreate({ ...publicCreate, discovery: 'invite_only', description: '', category: null })).toMatchObject({ discovery: 'invite_only', description: '', category: null });
  });

  it('counts server names in Unicode code points, as Cloud and its DB CHECK do', () => {
    // risk: data integrity; an 80-emoji name is valid on Cloud (160 UTF-16 units) and must not be refused here
    expect(rules.name('🥘'.repeat(80))).toBe('🥘'.repeat(80));
    expect(rules.name('🥘'.repeat(81))).toBeNull();
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { name: ' ' + '🥘'.repeat(80) + ' ' } })).toEqual({ serverId: 'srv-1', changes: { name: '🥘'.repeat(80) } });
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { name: '🥘'.repeat(81) } })).toBeNull();
  });

  it('keeps organization creates to name, visibility and org id only', () => {
    // risk: tenant isolation; a Create click must never write profile settings onto an existing org singleton
    expect(rules.parseCreate({ name: 'Ops', visibility: 'organization', orgId: ' org-1 ' })).toEqual({ name: 'Ops', visibility: 'organization', orgId: 'org-1' });
    expect(rules.parseCreate({ name: 'Ops', visibility: 'organization', orgId: 'org-1', agentPolicy: 'free' })).toBeNull();
    expect(rules.parseCreate({ name: 'Ops', visibility: 'organization', orgId: '  ' })).toBeNull();
  });
});

describe('ConversationServerProfileRules.parseUpdate (IPC PATCH boundary)', () => {
  it('accepts a partial whitelist and refuses empty, unknown, mistyped or unsafe-id payloads', () => {
    // risk: permissions/data integrity; only owner-editable profile fields may be patched, on a well-formed server id
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { description: ' New ', category: null } })).toEqual({ serverId: 'srv-1', changes: { description: 'New', category: null } });
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: {} })).toBeNull();
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { ownerUserId: 'me' } })).toBeNull();
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { notificationDefault: 'all' } })).toBeNull();
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { discovery: 'unlisted' } })).toBeNull();
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { a2aEnabled: 1 } })).toBeNull();
    expect(rules.parseUpdate({ serverId: '../admin', changes: { name: 'x' } })).toBeNull();
    expect(rules.parseUpdate({ serverId: 'srv-1', changes: { name: 'x' }, role: 'owner' })).toBeNull();
  });
});

describe('ConversationServerProfileRules.confirms', () => {
  it('confirms a save only when Cloud echoes every requested value', () => {
    // risk: data accuracy; the UI must never claim a field was saved when Cloud silently dropped it
    const echoed = rules.readProfile({ name: 'R', visibility: 'public', description: 'd', category: 'creators', discovery: 'listed', agentPolicy: 'free', a2aEnabled: false });
    expect(rules.confirms(echoed, { description: 'd', category: 'creators', agentPolicy: 'free', a2aEnabled: false })).toBe(true);
    expect(rules.confirms(echoed, { discovery: 'invite_only' })).toBe(false);
    // A legacy Cloud returns no profile fields at all.
    expect(rules.readProfile({ id: 's', name: 'R', visibility: 'public', ownerUserId: 'u', notificationDefault: 'all' })).toBeNull();
    expect(rules.confirms(null, { description: 'd' })).toBe(false);
  });
});
