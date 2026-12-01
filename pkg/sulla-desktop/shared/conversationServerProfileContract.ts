// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationServerIdRule } from './conversationDiscoveryContract';

/** The six owner-set Discover categories Cloud accepts (sulla-workers #434). "Local" in the mockup maps to small_business. */
export const CONVERSATION_SERVER_CATEGORIES = ['automation', 'small_business', 'developers', 'creators', 'agents_a2a', 'support'] as const;
export type ConversationServerCategory = typeof CONVERSATION_SERVER_CATEGORIES[number];

/** Labels in the order the approved Discover sidebar draws them. */
export const CONVERSATION_SERVER_CATEGORY_LABELS: Readonly<Record<ConversationServerCategory, string>> = {
  automation:     'Automation',
  small_business: 'Small business',
  developers:     'Developers',
  creators:       'Creators',
  agents_a2a:     'Agents and a2a',
  support:        'Support',
};

export type ConversationServerAgentPolicy = 'off' | 'mention' | 'free';
/** What the new UI offers. Cloud also has a legacy `unlisted` state that the UI only ever displays. */
export type ConversationServerFindability = 'listed' | 'invite_only';
export type ConversationServerDiscoveryState = ConversationServerFindability | 'unlisted';

export type ConversationServerProfileFields = {
  description: string;
  category: ConversationServerCategory | null;
  discovery: ConversationServerFindability;
  agentPolicy: ConversationServerAgentPolicy;
  a2aEnabled: boolean;
};

export type CreatePublicConversationServerInput = { name: string; visibility: 'public' } & ConversationServerProfileFields;
export type CreateOrganizationConversationServerInput = { name: string; visibility: 'organization'; orgId: string };
export type CreateConversationServerProfileInput = CreatePublicConversationServerInput | CreateOrganizationConversationServerInput;

/** The partial whitelist PATCH /conversation-servers/:id accepts from owners and admins. */
export type ConversationServerProfileChanges = Partial<{ name: string } & ConversationServerProfileFields>;
export type ConversationServerProfileUpdateInput = { serverId: string; changes: ConversationServerProfileChanges };

/** The profile as Cloud reports it; `discovery`/`category` exist only for public servers. */
export type ConversationServerProfile = {
  name: string;
  description: string;
  agentPolicy: ConversationServerAgentPolicy;
  a2aEnabled: boolean;
  discovery?: ConversationServerDiscoveryState;
  category?: ConversationServerCategory | null;
};

/** Whether Cloud confirmed the profile fields of a create: never claim a save Cloud did not echo back. */
export type ConversationServerProfileSaveOutcome = 'saved' | 'not_supported' | 'unconfirmed' | 'not_applicable';
export type ConversationServerCreateResult = { server: Record<string, unknown>; profile: ConversationServerProfileSaveOutcome };

export type ConversationServerProfileUpdateFailure =
  | 'invalid' | 'forbidden' | 'not_found' | 'unsupported' | 'unconfirmed' | 'session_expired' | 'unavailable'
  | 'conflict' | 'listing_required' | 'invalid_transition' | 'discovery_owner_only';

/** What a capability probe found: only a 200 without the flag means Cloud has no profiles. */
export type ConversationServerProfileSupportStatus = 'supported' | 'unsupported' | 'unreachable';
export type ConversationServerProfileUpdateResult =
  | { ok: true; profile: ConversationServerProfile }
  | { ok: false; code: ConversationServerProfileUpdateFailure };

/**
 * One copy of Cloud's profile rules (names 1–80 and descriptions up to 280 trimmed Unicode code points, as
 * Cloud and its DB CHECK count them; entering Listed needs a description and a category). The renderer validator, the IPC boundary and the Cloud client
 * all use it so a payload the renderer accepts is exactly the payload main will send.
 */
export class ConversationServerProfileRules {
  static readonly NAME_LIMIT = 80;
  static readonly DESCRIPTION_LIMIT = 280;
  private static readonly SERVER_IDS = new ConversationServerIdRule();
  private static readonly PROFILE_KEYS = ['description', 'category', 'discovery', 'agentPolicy', 'a2aEnabled'] as const;

  descriptionLength(value: string): number {
    return this.codePoints(value);
  }

  /** Trimmed length in Unicode code points (an emoji counts once, as in Cloud). */
  codePoints(value: string): number {
    return Array.from(value.trim()).length;
  }

  isCategory(value: unknown): value is ConversationServerCategory {
    return typeof value === 'string' && (CONVERSATION_SERVER_CATEGORIES as readonly string[]).includes(value);
  }

  isAgentPolicy(value: unknown): value is ConversationServerAgentPolicy {
    return value === 'off' || value === 'mention' || value === 'free';
  }

  isFindability(value: unknown): value is ConversationServerFindability {
    return value === 'listed' || value === 'invite_only';
  }

  /** Trimmed name within Cloud's limit, or null. */
  name(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const name = value.trim();
    return name && this.codePoints(name) <= ConversationServerProfileRules.NAME_LIMIT ? name : null;
  }

  /** Trimmed description within the limit, or null. */
  description(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    return this.descriptionLength(value) <= ConversationServerProfileRules.DESCRIPTION_LIMIT ? value.trim() : null;
  }

  /** Cloud refuses to list a public server without both a description and a category. */
  listable(description: string, category: ConversationServerCategory | null | undefined): boolean {
    return !!description.trim() && this.isCategory(category);
  }

  /** Parses an untrusted create payload (IPC input) into exactly what may be sent, or null. */
  parseCreate(value: unknown): CreateConversationServerProfileInput | null {
    if (!this.isRecord(value)) return null;
    const name = this.name(value.name);
    if (!name) return null;
    if (value.visibility === 'organization') {
      if (!this.hasOnly(value, ['name', 'visibility', 'orgId'])) return null;
      const orgId = typeof value.orgId === 'string' ? value.orgId.trim() : '';
      return orgId ? { name, visibility: 'organization', orgId } : null;
    }
    if (value.visibility !== 'public' || !this.hasOnly(value, ['name', 'visibility', ...ConversationServerProfileRules.PROFILE_KEYS])) return null;
    const description = this.description(value.description);
    const category = value.category === null ? null : this.isCategory(value.category) ? value.category : undefined;
    if (description === null || category === undefined || !this.isFindability(value.discovery) || !this.isAgentPolicy(value.agentPolicy) || typeof value.a2aEnabled !== 'boolean') return null;
    if (value.discovery === 'listed' && !this.listable(description, category)) return null;
    return { name, visibility: 'public', description, category, discovery: value.discovery, agentPolicy: value.agentPolicy, a2aEnabled: value.a2aEnabled };
  }

  /** Parses an untrusted PATCH payload (IPC input). Unknown fields, wrong types and empty changes are refused. */
  parseUpdate(value: unknown): ConversationServerProfileUpdateInput | null {
    if (!this.isRecord(value) || !this.hasOnly(value, ['serverId', 'changes'])) return null;
    if (!ConversationServerProfileRules.SERVER_IDS.accepts(value.serverId) || !this.isRecord(value.changes)) return null;
    const raw = value.changes;
    if (!Object.keys(raw).length || !this.hasOnly(raw, ['name', ...ConversationServerProfileRules.PROFILE_KEYS])) return null;
    const changes: ConversationServerProfileChanges = {};
    if (raw.name !== undefined) {
      const name = this.name(raw.name);
      if (!name) return null;
      changes.name = name;
    }
    if (raw.description !== undefined) {
      const description = this.description(raw.description);
      if (description === null) return null;
      changes.description = description;
    }
    if (raw.category !== undefined) {
      const category = raw.category === null ? null : this.isCategory(raw.category) ? raw.category : undefined;
      if (category === undefined) return null;
      changes.category = category;
    }
    if (raw.discovery !== undefined) {
      if (!this.isFindability(raw.discovery)) return null;
      changes.discovery = raw.discovery;
    }
    if (raw.agentPolicy !== undefined) {
      if (!this.isAgentPolicy(raw.agentPolicy)) return null;
      changes.agentPolicy = raw.agentPolicy;
    }
    if (raw.a2aEnabled !== undefined) {
      if (typeof raw.a2aEnabled !== 'boolean') return null;
      changes.a2aEnabled = raw.a2aEnabled;
    }
    return { serverId: value.serverId, changes };
  }

  /** Reads Cloud's server DTO into a profile; null when Cloud did not send the profile fields. */
  readProfile(value: unknown): ConversationServerProfile | null {
    if (!this.isRecord(value) || typeof value.name !== 'string' || typeof value.description !== 'string') return null;
    if (!this.isAgentPolicy(value.agentPolicy) || typeof value.a2aEnabled !== 'boolean') return null;
    const profile: ConversationServerProfile = { name: value.name, description: value.description, agentPolicy: value.agentPolicy, a2aEnabled: value.a2aEnabled };
    if (value.visibility === 'public') {
      const discovery = value.discovery === 'unlisted' || this.isFindability(value.discovery) ? value.discovery : undefined;
      const category = value.category === null || value.category === undefined ? null : this.isCategory(value.category) ? value.category : undefined;
      if (discovery === undefined || category === undefined) return null;
      profile.discovery = discovery;
      profile.category = category;
    }
    return profile;
  }

  /** True only when Cloud's returned profile carries every requested value. */
  confirms(profile: ConversationServerProfile | null, requested: ConversationServerProfileChanges): boolean {
    if (!profile) return false;
    return (Object.keys(requested) as (keyof ConversationServerProfileChanges)[])
      .every(key => (profile as Record<string, unknown>)[key] === requested[key]);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private hasOnly(value: Record<string, unknown>, allowed: readonly string[]): boolean {
    return Object.keys(value).every(key => allowed.includes(key));
  }
}
