// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationServerAgentPosting,
  ConversationServerDiscoverability,
  ConversationServerPreviewChannel,
  ConversationServerVisibility,
} from './CreateConversationServerDialog.types';

/**
 * Holds the server dialog's form and preview state. The create IPC currently
 * persists only name/visibility/orgId; the other selections stay in the UI
 * preview and must not be added to the request until Cloud supports them.
 */
export class CreateConversationServerDialogDraft {
  name = '';
  visibility: ConversationServerVisibility = 'public';
  orgId = '';
  discoverability: ConversationServerDiscoverability = 'listed';
  agentPosting: ConversationServerAgentPosting = 'mention';
  a2aChannel = true;

  reset(defaultOrganizationId = ''): void {
    this.name = '';
    this.visibility = 'public';
    this.orgId = defaultOrganizationId;
    this.discoverability = 'listed';
    this.agentPosting = 'mention';
    this.a2aChannel = true;
  }

  setVisibility(visibility: ConversationServerVisibility): void {
    this.visibility = visibility;
    if (visibility === 'organization') this.a2aChannel = true;
  }

  setDiscoverability(discoverability: ConversationServerDiscoverability): void {
    this.discoverability = discoverability;
  }

  setAgentPosting(agentPosting: ConversationServerAgentPosting): void {
    this.agentPosting = agentPosting;
  }

  toggleA2aChannel(): void {
    if (this.visibility === 'public') this.a2aChannel = !this.a2aChannel;
  }

  previewChannels(): ConversationServerPreviewChannel[] {
    const channels: ConversationServerPreviewChannel[] = [{ name: 'general', kind: 'text' }];
    if (this.visibility === 'public') channels.push({ name: 'support', kind: 'support' });
    if (this.a2aChannel || this.visibility === 'organization') channels.push({ name: 'agents-a2a', kind: 'a2a' });
    return channels;
  }
}
