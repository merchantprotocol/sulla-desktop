// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationServerProfileEditor } from './ConversationServerProfileEditor';
import type { ConversationServer } from './ConversationServersData';

const publicServer = (overrides: Partial<ConversationServer> = {}): ConversationServer => ({
  id: 'srv', name: 'Recipes', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all',
  description: 'Swap recipes', category: 'creators', discovery: 'invite_only', agentPolicy: 'mention', a2aEnabled: true, ...overrides,
});

describe('ConversationServerProfileEditor', () => {
  it('sends only the fields the owner changed', () => {
    // risk: data accuracy; an untouched field must never be rewritten with a stale value
    const editor = new ConversationServerProfileEditor(publicServer());
    editor.setAgentPosting('free');
    editor.description = '  Better recipes ';
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'free', description: 'Better recipes' } });
  });

  it('reports no change instead of sending an empty PATCH', () => {
    // risk: data accuracy; Cloud refuses an empty patch, and nothing should be written
    expect(new ConversationServerProfileEditor(publicServer()).validate()).toMatchObject({ valid: false, field: 'none' });
  });

  it('keeps a legacy unlisted server unlisted until the owner explicitly chooses Listed or Invite link only', () => {
    // risk: permissions/access; unlisted is not invite-only, so it must never be silently converted
    const editor = new ConversationServerProfileEditor(publicServer({ discovery: 'unlisted' }));
    editor.setAgentPosting('off');
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'off' } });
    editor.setDiscoverability('invite_only');
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'off', discovery: 'invite_only' } });
  });

  it('requires a description and category before switching to Listed', () => {
    // risk: data accuracy; Cloud refuses listing without both, so the form must stop first
    const editor = new ConversationServerProfileEditor(publicServer({ description: '', category: null }));
    editor.setDiscoverability('listed');
    expect(editor.validate()).toMatchObject({ valid: false, field: 'description' });
    editor.description = 'Recipes and vendors';
    expect(editor.validate()).toMatchObject({ valid: false, field: 'category' });
    editor.category = 'small_business';
    expect(editor.validate()).toEqual({ valid: true, changes: { description: 'Recipes and vendors', category: 'small_business', discovery: 'listed' } });
  });

  it('never sends discovery, category or A2A off for an organization server', () => {
    // risk: tenant isolation; org servers are never listed and their A2A is always on (Cloud refuses these writes)
    const editor = new ConversationServerProfileEditor({ name: 'Ops', visibility: 'organization', agentPolicy: 'off', a2aEnabled: true });
    editor.toggleA2a();
    editor.setDiscoverability('listed');
    editor.category = 'support';
    editor.setAgentPosting('mention');
    expect(editor.a2aEnabled).toBe(true);
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'mention' } });
  });

  it('counts names in code points: 80 emoji save, 81 are refused', () => {
    // risk: data integrity; Desktop must accept exactly what Cloud and its DB CHECK accept
    const editor = new ConversationServerProfileEditor(publicServer());
    editor.name = '🥘'.repeat(80);
    expect(editor.validate()).toEqual({ valid: true, changes: { name: '🥘'.repeat(80) } });
    editor.name = '🥘'.repeat(81);
    expect(editor.validate()).toMatchObject({ valid: false, field: 'name' });
  });

  it('does not re-validate an unchanged legacy long name, so other edits still save', () => {
    // risk: data accuracy; a server named before the 80 limit must not be locked out of every other setting
    const legacy = 'x'.repeat(100);
    const editor = new ConversationServerProfileEditor(publicServer({ name: legacy }));
    editor.setAgentPosting('free');
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'free' } });
  });

  it('lets a legacy listed server with no description or category save other changes', () => {
    // risk: data accuracy; Cloud only requires both when ENTERING Listed, so old listed servers stay editable
    const editor = new ConversationServerProfileEditor(publicServer({ discovery: 'listed', description: '', category: null }));
    editor.setAgentPosting('free');
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'free' } });
  });

  it('refuses clearing a set description or category while the server stays listed', () => {
    // risk: data integrity; Cloud refuses it (listing_profile_required), so the form stops first
    const editor = new ConversationServerProfileEditor(publicServer({ discovery: 'listed' }));
    editor.description = '  ';
    expect(editor.validate()).toMatchObject({ valid: false, field: 'description' });
    editor.description = 'Swap recipes';
    editor.category = '';
    expect(editor.validate()).toMatchObject({ valid: false, field: 'category' });
    editor.setDiscoverability('invite_only');
    expect(editor.validate()).toEqual({ valid: true, changes: { category: null, discovery: 'invite_only' } });
  });

  it('never sends discovery from an admin, who sees it read-only, but saves their other edits', () => {
    // risk: permissions; only the owner may list or unlist a server (Cloud 403s an admin's discovery write)
    const editor = new ConversationServerProfileEditor(publicServer(), false);
    expect(editor.discoveryReadOnly).toBe(true);
    editor.setDiscoverability('listed');
    editor.discoverability = 'listed';
    editor.setAgentPosting('free');
    expect(editor.validate()).toEqual({ valid: true, changes: { agentPolicy: 'free' } });
  });

  it('lets an organization server change its description', () => {
    // risk: data accuracy; Cloud stores an org description, so the edit must be sent (but never a category)
    const editor = new ConversationServerProfileEditor({ name: 'Ops', visibility: 'organization', description: '', agentPolicy: 'off', a2aEnabled: true });
    editor.description = ' Runbooks and on-call ';
    expect(editor.validate()).toEqual({ valid: true, changes: { description: 'Runbooks and on-call' } });
  });

  it('starts a Cloud without profile fields from safe, honest values', () => {
    // risk: data accuracy; missing fields are shown as off/unlisted, never as the mockup's optimistic defaults
    const editor = new ConversationServerProfileEditor({ name: 'Old', visibility: 'public' });
    expect([editor.description, editor.category, editor.discoverability, editor.agentPosting, editor.a2aEnabled]).toEqual(['', '', 'unlisted', 'off', false]);
  });
});
