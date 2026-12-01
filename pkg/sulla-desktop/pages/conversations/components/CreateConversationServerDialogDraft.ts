// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerCategory } from '../../../shared/conversationServerProfileContract';
import type {
  ConversationServerAgentPosting,
  ConversationServerDiscoverability,
  ConversationServerPreviewChannel,
  ConversationServerVisibility,
} from './CreateConversationServerDialog.types';

/**
 * The server dialog's form state. Defaults are the approved mockup's selected state for a new public server:
 * listed in Discover, agents post when @mentioned, #agents-a2a on. Category has no default: the owner picks one.
 * Organization servers always keep A2A on (the mockup's locked "Always on" switch).
 */
export class CreateConversationServerDialogDraft {
  name = '';
  visibility: ConversationServerVisibility = 'public';
  orgId = '';
  description = '';
  category: ConversationServerCategory | '' = '';
  discoverability: ConversationServerDiscoverability = 'listed';
  agentPosting: ConversationServerAgentPosting = 'mention';
  private publicA2a = true;

  get a2aChannel(): boolean {
    return this.visibility === 'organization' ? true : this.publicA2a;
  }

  /** Org servers cannot turn A2A off, so the switch is locked for them. */
  get a2aLocked(): boolean {
    return this.visibility === 'organization';
  }

  reset(defaultOrganizationId = ''): void {
    this.name = '';
    this.visibility = 'public';
    this.orgId = defaultOrganizationId;
    this.description = '';
    this.category = '';
    this.discoverability = 'listed';
    this.agentPosting = 'mention';
    this.publicA2a = true;
  }

  setVisibility(visibility: ConversationServerVisibility): void {
    this.visibility = visibility;
  }

  setDiscoverability(value: ConversationServerDiscoverability): void {
    this.discoverability = value;
  }

  setAgentPosting(value: ConversationServerAgentPosting): void {
    this.agentPosting = value;
  }

  toggleA2aChannel(): void {
    if (!this.a2aLocked) this.publicA2a = !this.publicA2a;
  }

  /** Only channels Cloud actually creates with a new server: #general. */
  previewChannels(): ConversationServerPreviewChannel[] {
    return [{ name: 'general', kind: 'text' }];
  }
}
