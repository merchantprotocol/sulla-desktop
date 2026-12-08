// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentPolicy, VaultItemPlaintext } from '@sulla/vault-crypto';

import { HumanWebsiteLoginPolicy } from './HumanWebsiteLoginPolicy.js';
import type { ItemRow } from './LocalAuthorityTypes.js';
import { MAX_CREDENTIAL_BYTES } from './LocalAuthorityLimits.js';
import { WebsiteLoginMetadata } from './WebsiteLoginMetadata.js';

interface LoginFields {
  username?: string;
  password?: string;
}

export interface HumanWebsiteLoginListing {
  origins: string[];
  policy: AgentPolicy;
  connected: boolean;
  username?: string;
  password?: string;
}

/** Resolves one saved login, never combining fields from two representations. */
export class HumanWebsiteLoginResolver {
  constructor(
    private readonly metadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
    private readonly policy: HumanWebsiteLoginPolicy = new HumanWebsiteLoginPolicy(),
  ) {}

  forListing(row: ItemRow, item: VaultItemPlaintext, agentId: string): HumanWebsiteLoginListing | null {
    const resolved = this.resolve(row, item, agentId);
    if (!resolved) return null;
    const listing: HumanWebsiteLoginListing = {
      origins: resolved.origins,
      policy: resolved.policy,
      connected: this.isComplete(resolved),
    };
    if (resolved.policy.level === 'full') {
      listing.username = resolved.username;
      listing.password = resolved.password;
    }
    return listing;
  }

  forFill(row: ItemRow, item: VaultItemPlaintext, agentId: string, tabOrigin: string) {
    const resolved = this.resolve(row, item, agentId);
    if (!resolved || (resolved.policy.level !== 'autofill' && resolved.policy.level !== 'full') ||
        !resolved.origins.some(origin => this.metadata.matchesHumanLoginSite(origin, tabOrigin))) return null;
    return resolved;
  }

  private resolve(row: ItemRow, item: VaultItemPlaintext, _agentId: string) {
    const itemSetting = item.agentPolicy !== undefined
      ? item.agentPolicy
      : row.agent_policy !== undefined ? row.agent_policy : item.integration?.properties?.llm_access;
    const policy = this.policy.parse(itemSetting);
    if (!policy) return null;
    const source = this.resolveSource(row.integration_ref, item);
    return source ? { ...source, policy } : null;
  }

  private resolveSource(integrationRef: ItemRow['integration_ref'], item: VaultItemPlaintext) {
    const top = { username: item.username, password: item.password };
    const savedOrigins = this.metadata.originsFromItemUris(item.uris);
    if (integrationRef === null) {
      return item.type === 'login' && savedOrigins.length ? { ...top, origins: savedOrigins } : null;
    }

    const integration = item.integration;
    if (integration?.integrationId !== 'website' || typeof integration.accountId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(integration.accountId) ||
        integrationRef !== `website/${ integration.accountId }`) return null;

    const embedded = { username: integration.properties?.username, password: integration.properties?.password };
    const linkedOrigin = this.metadata.originFrom(integration.properties?.website_url);
    const hasSavedUris = item.uris !== undefined && (!Array.isArray(item.uris) || item.uris.length > 0);
    if (hasSavedUris) {
      if (this.hasPair(top)) return savedOrigins.length ? { ...top, origins: savedOrigins } : null;
      if (!this.hasPair(embedded)) return savedOrigins.length ? { ...top, origins: savedOrigins } : null;
      // An embedded-only pair is bound to its own URL, and saved URI restrictions still apply.
      const origins = savedOrigins.filter(origin => origin === linkedOrigin);
      return origins.length ? { ...embedded, origins } : null;
    }
    // Legacy integration-only items have no saved URIs. Prefer the item's top-level
    // credentials when present; otherwise use the linked integration properties.
    const credentials = this.hasPair(top) ? top : embedded;
    return linkedOrigin && this.hasPair(credentials) ? { ...credentials, origins: [linkedOrigin] } : null;
  }

  private isComplete(fields: LoginFields): boolean {
    return this.hasPair(fields) &&
      Buffer.byteLength(fields.username) + Buffer.byteLength(fields.password) <= MAX_CREDENTIAL_BYTES;
  }

  private hasPair(fields: LoginFields): fields is { username: string; password: string } {
    return typeof fields.username === 'string' && !!fields.username &&
      typeof fields.password === 'string' && !!fields.password;
  }

}
