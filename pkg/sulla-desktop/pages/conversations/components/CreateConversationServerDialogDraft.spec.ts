// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';
import { CreateConversationServerDialogDraft } from './CreateConversationServerDialogDraft';

describe('CreateConversationServerDialogDraft', () => {
  it('keeps the proposed public channel preview and A2A on when toggled', () => {
    // risk: data accuracy; unsupported channel choices must not change preview state
    const draft = new CreateConversationServerDialogDraft();

    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'support', 'agents-a2a']);
    draft.toggleA2aChannel();
    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'support', 'agents-a2a']);
    expect(draft.a2aChannel).toBe(true);
  });

  it('keeps the organization A2A preview enabled and excludes the public support channel', () => {
    // risk: data accuracy; A2A stays locked on in every preview and support is public-only
    const draft = new CreateConversationServerDialogDraft();
    draft.setVisibility('organization');
    draft.toggleA2aChannel();

    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'agents-a2a']);
    expect(draft.a2aChannel).toBe(true);
  });

  it('rejects unsupported findability and posting mutations and keeps the public create payload unchanged', () => {
    // risk: data accuracy; unsupported options must not enter draft state or the server-create payload
    const draft = new CreateConversationServerDialogDraft();
    draft.name = 'Sulla Recipes Club';
    expect(Reflect.set(draft, 'discoverability', 'invite_only')).toBe(false);
    expect(Reflect.set(draft, 'agentPosting', 'off')).toBe(false);
    expect(Reflect.set(draft, 'agentPosting', 'free')).toBe(false);
    expect(Reflect.set(draft, 'a2aChannel', false)).toBe(false);
    expect(draft.discoverability).toBe('listed');
    expect(draft.agentPosting).toBe('mention');
    expect(draft.a2aChannel).toBe(true);
    draft.toggleA2aChannel();
    const requests: unknown[] = [];

    const result = new CreateConversationServerValidator().submit(draft, [], request => requests.push(request));

    expect(result.valid).toBe(true);
    expect(requests).toEqual([{ name: 'Sulla Recipes Club', visibility: 'public' }]);
  });

  it('keeps unsupported choices out of the existing organization create payload', () => {
    // risk: data accuracy; organization creation may send only the established org visibility and id
    const draft = new CreateConversationServerDialogDraft();
    draft.name = 'Team Recipes';
    draft.setVisibility('organization');
    draft.orgId = 'org-1';
    const requests: unknown[] = [];

    const result = new CreateConversationServerValidator().submit(
      draft,
      [{ orgId: 'org-1', name: 'Recipes' }],
      request => requests.push(request),
    );

    expect(result.valid).toBe(true);
    expect(requests).toEqual([{ name: 'Team Recipes', visibility: 'organization', orgId: 'org-1' }]);
  });
});
