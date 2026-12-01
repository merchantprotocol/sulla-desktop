// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';
import { CreateConversationServerDialogDraft } from './CreateConversationServerDialogDraft';

const submit = (draft: CreateConversationServerDialogDraft, organizations = [] as { orgId: string; name: string }[]) => {
  const requests: unknown[] = [];
  const result = new CreateConversationServerValidator().submit(draft, organizations, request => requests.push(request));
  return { result, requests };
};

describe('CreateConversationServerDialogDraft', () => {
  it('starts from the approved mockup state: listed, agents when @mentioned, #agents-a2a on, no category', () => {
    // risk: data accuracy; defaults are what an owner creates without touching anything
    const draft = new CreateConversationServerDialogDraft();
    expect([draft.discoverability, draft.agentPosting, draft.a2aChannel, draft.category]).toEqual(['listed', 'mention', true, '']);
  });

  it('sends the selected public choices, not the defaults', () => {
    // risk: data accuracy; every control the owner changes must change the create payload
    const draft = new CreateConversationServerDialogDraft();
    draft.name = 'Sulla Recipes Club';
    draft.description = 'Swap recipes';
    draft.category = 'creators';
    draft.setDiscoverability('invite_only');
    draft.setAgentPosting('off');
    draft.toggleA2aChannel();

    const { result, requests } = submit(draft);

    expect(result.valid).toBe(true);
    expect(requests).toEqual([{ name: 'Sulla Recipes Club', visibility: 'public', description: 'Swap recipes', category: 'creators', discovery: 'invite_only', agentPolicy: 'off', a2aEnabled: false }]);
  });

  it('blocks a listed public server until it has a description and a category', () => {
    // risk: data accuracy; Cloud refuses to list without both, so nothing is sent
    const draft = new CreateConversationServerDialogDraft();
    draft.name = 'Recipes';
    expect(submit(draft)).toMatchObject({ result: { valid: false, field: 'description' }, requests: [] });
  });

  it('keeps A2A locked on for organization servers and keeps profile choices out of the org payload', () => {
    // risk: data accuracy; org A2A is always on, and an org Create must not try to write a profile Cloud would refuse
    const draft = new CreateConversationServerDialogDraft();
    draft.name = 'Team Recipes';
    draft.toggleA2aChannel();
    draft.setVisibility('organization');
    draft.orgId = 'org-1';
    draft.toggleA2aChannel();
    expect(draft.a2aChannel).toBe(true);
    expect(draft.a2aLocked).toBe(true);

    const { result, requests } = submit(draft, [{ orgId: 'org-1', name: 'Recipes' }]);
    expect(result.valid).toBe(true);
    expect(requests).toEqual([{ name: 'Team Recipes', visibility: 'organization', orgId: 'org-1' }]);
  });

  it('previews only #general, the one channel Cloud creates with a server, and reset restores defaults', () => {
    // risk: data accuracy; the preview must not show channels Cloud does not create
    const draft = new CreateConversationServerDialogDraft();
    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general']);
    draft.setAgentPosting('free');
    draft.toggleA2aChannel();
    draft.category = 'support';
    draft.reset('org-9');
    expect([draft.agentPosting, draft.a2aChannel, draft.category, draft.orgId]).toEqual(['mention', true, '', 'org-9']);
  });
});
