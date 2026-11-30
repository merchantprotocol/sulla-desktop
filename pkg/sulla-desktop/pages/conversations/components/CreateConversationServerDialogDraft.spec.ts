// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CreateConversationServerValidator } from './CreateConversationServerValidator';
import { CreateConversationServerDialogDraft } from './CreateConversationServerDialogDraft';

describe('CreateConversationServerDialogDraft', () => {
  it('previews the approved public channels and updates that preview when A2A is toggled', () => {
    // risk: data accuracy; the preview must match the selected channel configuration without inventing channels
    const draft = new CreateConversationServerDialogDraft();

    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'support', 'agents-a2a']);
    draft.toggleA2aChannel();
    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'support']);
    draft.toggleA2aChannel();
    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'support', 'agents-a2a']);
  });

  it('keeps the organization A2A preview enabled and excludes the public support channel', () => {
    // risk: data accuracy; organization defaults must not claim the public-only support channel or disable org A2A
    const draft = new CreateConversationServerDialogDraft();
    draft.toggleA2aChannel();
    draft.setVisibility('organization');
    draft.toggleA2aChannel();

    expect(draft.previewChannels().map(channel => channel.name)).toEqual(['general', 'agents-a2a']);
    expect(draft.a2aChannel).toBe(true);
  });

  it('keeps unsupported discoverability and agent policy out of the existing create request', () => {
    // risk: data accuracy; never send fields the server-create endpoint does not support
    const draft = new CreateConversationServerDialogDraft();
    draft.name = 'Sulla Recipes Club';
    draft.setDiscoverability('invite_only');
    draft.setAgentPosting('off');
    draft.toggleA2aChannel();
    const requests: unknown[] = [];

    expect(draft.discoverability).toBe('invite_only');
    expect(draft.agentPosting).toBe('off');
    const result = new CreateConversationServerValidator().submit(draft, [], request => requests.push(request));

    expect(result.valid).toBe(true);
    expect(requests).toEqual([{ name: 'Sulla Recipes Club', visibility: 'public' }]);
  });
});
