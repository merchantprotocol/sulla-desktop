// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  ConversationServerProfileRules,
  type ConversationServerAgentPolicy,
  type ConversationServerCategory,
  type ConversationServerDiscoveryState,
  type ConversationServerFindability,
  type ConversationServerProfileChanges,
} from '../../shared/conversationServerProfileContract';
import type { ConversationServer } from './ConversationServersData';

export type ConversationServerProfileEditorResult =
  | { valid: true; changes: ConversationServerProfileChanges }
  | { valid: false; field: 'name' | 'description' | 'category' | 'none'; message: string };

/**
 * Server settings' profile form. Starts from what Cloud reported for the server and sends only what the owner
 * changed. A legacy `unlisted` server stays unlisted until the owner picks Listed or Invite link only, and an
 * organization server never sends discovery or category, nor turns A2A off (Cloud refuses all three).
 */
export class ConversationServerProfileEditor {
  name: string;
  description: string;
  category: ConversationServerCategory | '';
  discoverability: ConversationServerDiscoveryState;
  agentPosting: ConversationServerAgentPolicy;
  private publicA2a: boolean;
  private readonly initial: Readonly<{ name: string; description: string; category: ConversationServerCategory | ''; discoverability: ConversationServerDiscoveryState; agentPosting: ConversationServerAgentPolicy; a2a: boolean }>;

  constructor(readonly server: Pick<ConversationServer, 'name' | 'visibility' | 'description' | 'category' | 'discovery' | 'agentPolicy' | 'a2aEnabled'>, private readonly rules = new ConversationServerProfileRules()) {
    this.initial = {
      name:            server.name,
      description:     server.description ?? '',
      category:        server.category ?? '',
      discoverability: server.discovery ?? 'unlisted',
      agentPosting:    server.agentPolicy ?? 'off',
      a2a:             server.visibility === 'organization' ? true : server.a2aEnabled === true,
    };
    this.name = this.initial.name;
    this.description = this.initial.description;
    this.category = this.initial.category;
    this.discoverability = this.initial.discoverability;
    this.agentPosting = this.initial.agentPosting;
    this.publicA2a = this.initial.a2a;
  }

  get isPublic(): boolean { return this.server.visibility === 'public'; }
  get a2aLocked(): boolean { return !this.isPublic; }
  get a2aEnabled(): boolean { return this.a2aLocked ? true : this.publicA2a; }

  setDiscoverability(value: ConversationServerFindability): void { this.discoverability = value; }
  setAgentPosting(value: ConversationServerAgentPolicy): void { this.agentPosting = value; }
  toggleA2a(): void { if (!this.a2aLocked) this.publicA2a = !this.publicA2a; }

  validate(): ConversationServerProfileEditorResult {
    const name = this.rules.name(this.name);
    if (!name) return { valid: false, field: 'name', message: `Server names need 1 to ${ ConversationServerProfileRules.NAME_LIMIT } characters.` };
    const description = this.rules.description(this.description);
    if (description === null) return { valid: false, field: 'description', message: `Descriptions can be up to ${ ConversationServerProfileRules.DESCRIPTION_LIMIT } characters.` };
    if (this.isPublic && this.discoverability === 'listed') {
      if (!description) return { valid: false, field: 'description', message: 'Add a description before listing the server in Discover.' };
      if (!this.category) return { valid: false, field: 'category', message: 'Choose a category to list the server in Discover.' };
    }
    const changes: ConversationServerProfileChanges = {};
    if (name !== this.initial.name) changes.name = name;
    if (this.agentPosting !== this.initial.agentPosting) changes.agentPolicy = this.agentPosting;
    if (this.isPublic) {
      if (description !== this.initial.description.trim()) changes.description = description;
      if (this.category !== this.initial.category) changes.category = this.category || null;
      if (this.discoverability !== this.initial.discoverability && this.discoverability !== 'unlisted') changes.discovery = this.discoverability;
      if (this.publicA2a !== this.initial.a2a) changes.a2aEnabled = this.publicA2a;
    }
    if (!Object.keys(changes).length) return { valid: false, field: 'none', message: 'Nothing has changed.' };
    return { valid: true, changes };
  }
}
