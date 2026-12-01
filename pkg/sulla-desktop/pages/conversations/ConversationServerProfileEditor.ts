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

type EditorServer = Pick<ConversationServer, 'name' | 'visibility' | 'description' | 'category' | 'discovery' | 'agentPolicy' | 'a2aEnabled'>;

/**
 * Server settings' profile form. Starts from what Cloud reported for the server and sends only what changed.
 * It mirrors Cloud's rules (sulla-workers #434): a name is checked only when edited, so a legacy long name never
 * blocks other edits; description and category are required only when ENTERING Listed, and an already-listed
 * server may not clear one that is set. Only the owner may change discovery (`canChangeDiscovery`). A legacy
 * `unlisted` server stays unlisted until the owner picks a value. Organization servers never send discovery or
 * category, nor turn A2A off (Cloud refuses all three), but their name, description and agent rule are editable.
 */
export class ConversationServerProfileEditor {
  name: string;
  description: string;
  category: ConversationServerCategory | '';
  discoverability: ConversationServerDiscoveryState;
  agentPosting: ConversationServerAgentPolicy;
  private publicA2a: boolean;
  private readonly initial: Readonly<{ name: string; description: string; category: ConversationServerCategory | ''; discoverability: ConversationServerDiscoveryState; agentPosting: ConversationServerAgentPolicy; a2a: boolean }>;

  constructor(
    readonly server: EditorServer,
    readonly canChangeDiscovery = true,
    private readonly rules = new ConversationServerProfileRules(),
  ) {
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
  /** Whether this viewer sees "Who can find it" as a read-only value (a public server's admin). */
  get discoveryReadOnly(): boolean { return this.isPublic && !this.canChangeDiscovery; }

  setDiscoverability(value: ConversationServerFindability): void { if (!this.discoveryReadOnly) this.discoverability = value; }
  setAgentPosting(value: ConversationServerAgentPolicy): void { this.agentPosting = value; }
  toggleA2a(): void { if (!this.a2aLocked) this.publicA2a = !this.publicA2a; }

  validate(): ConversationServerProfileEditorResult {
    const changes: ConversationServerProfileChanges = {};
    if (this.name !== this.initial.name) {
      const name = this.rules.name(this.name);
      if (!name) return { valid: false, field: 'name', message: `Server names need 1 to ${ ConversationServerProfileRules.NAME_LIMIT } characters.` };
      if (name !== this.initial.name) changes.name = name;
    }
    const description = this.rules.description(this.description);
    if (description === null) return { valid: false, field: 'description', message: `Descriptions can be up to ${ ConversationServerProfileRules.DESCRIPTION_LIMIT } characters.` };
    if (description !== this.initial.description.trim()) changes.description = description;
    if (this.agentPosting !== this.initial.agentPosting) changes.agentPolicy = this.agentPosting;
    if (this.isPublic) {
      const listingError = this.listingError(description);
      if (listingError) return listingError;
      if (this.category !== this.initial.category) changes.category = this.category || null;
      if (this.canChangeDiscovery && this.discoverability !== this.initial.discoverability && this.discoverability !== 'unlisted') changes.discovery = this.discoverability;
      if (this.publicA2a !== this.initial.a2a) changes.a2aEnabled = this.publicA2a;
    }
    if (!Object.keys(changes).length) return { valid: false, field: 'none', message: 'Nothing has changed.' };
    return { valid: true, changes };
  }

  /** Cloud's listing rule: required on entering Listed; once listed, a set field may not be cleared. */
  private listingError(description: string): ConversationServerProfileEditorResult | null {
    const discoverability = this.canChangeDiscovery ? this.discoverability : this.initial.discoverability;
    if (discoverability !== 'listed') return null;
    if (this.initial.discoverability !== 'listed') {
      if (!description) return { valid: false, field: 'description', message: 'Add a description before listing the server in Discover.' };
      if (!this.category) return { valid: false, field: 'category', message: 'Choose a category to list the server in Discover.' };
      return null;
    }
    if (!description && this.initial.description.trim()) return { valid: false, field: 'description', message: 'A listed server needs its description. Choose Invite link only to remove it.' };
    if (!this.category && this.initial.category) return { valid: false, field: 'category', message: 'A listed server needs its category. Choose Invite link only to remove it.' };
    return null;
  }
}
