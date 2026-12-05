// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

/** Canonical website routing metadata shared by the agent and Desktop fill paths. */
export interface WebsiteLoginSiteParts {
  protocol: 'http:' | 'https:';
  hostname: string;
  port: string;
}

export class WebsiteLoginMetadata {
  /** Namespaced human Login handle; metadata projection suppresses an occupied custom agent ID. */
  accountIdForHumanItem(itemId: unknown): string | null {
    return typeof itemId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId)
      ? `item-${ itemId.toLowerCase() }`
      : null;
  }

  /** Returns the UUID only for a handle minted by accountIdForHumanItem. */
  humanItemIdFromAccountId(accountId: unknown): string | null {
    if (typeof accountId !== 'string') return null;
    const match = /^item-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(accountId);
    return match?.[1]?.toLowerCase() ?? null;
  }

  isHumanItemAccountId(accountId: unknown): boolean {
    return this.humanItemIdFromAccountId(accountId) !== null;
  }

  /**
   * Canonical, unique http(s) origins from encrypted Login URIs whose saved
   * matcher can be enforced with origin-only metadata. Path-based, `never`,
   * and unknown rules are excluded rather than widened to an origin grant.
   */
  originsFromItemUris(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const origins: string[] = [];
    for (const entry of value) {
      const uriEntry = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
      const match = uriEntry?.match;
      if (match !== undefined && match !== null && match !== 'default' && match !== 'domain' && match !== 'host') continue;
      const uri = uriEntry?.uri;
      const origin = this.originFrom(uri);
      if (origin && !origins.includes(origin)) origins.push(origin);
    }
    return origins;
  }

  /** Saved URIs take precedence; only a verified website link can supply a legacy URL. */
  originsFromHumanLogin(integrationRef: string | null, item: VaultItemPlaintext): string[] {
    if (integrationRef === null) return this.originsFromItemUris(item.uris);
    const integration = item.integration;
    if (integration?.integrationId !== 'website' || typeof integration.accountId !== 'string' ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(integration.accountId) ||
        integrationRef !== `website/${ integration.accountId }`) return [];
    // Do not widen a saved URI (including one whose matcher disallows origin-only use).
    if (item.uris !== undefined && (!Array.isArray(item.uris) || item.uris.length > 0)) {
      return this.originsFromItemUris(item.uris);
    }
    const origin = this.originFrom(integration.properties?.website_url);
    return origin ? [origin] : [];
  }

  /** Parse a broker's JSON-encoded origin list, skipping malformed and non-web entries. */
  originsFromMetadata(value: unknown): string[] {
    let values: unknown = value;
    if (typeof value === 'string') {
      try {
        const parsed: unknown = JSON.parse(value);
        values = Array.isArray(parsed) ? parsed : [value];
      } catch {
        values = [value];
      }
    }
    if (!Array.isArray(values)) return [];
    const origins: string[] = [];
    for (const entry of values) {
      const origin = this.originFrom(entry);
      if (origin && !origins.includes(origin)) origins.push(origin);
    }
    return origins;
  }

  sitePartsFrom(value: unknown): WebsiteLoginSiteParts | null {
    if (typeof value !== 'string' || !value) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return { protocol: url.protocol, hostname: url.hostname, port: url.port };
    } catch {
      return null;
    }
  }

  originFrom(value: unknown): string | null {
    if (typeof value !== 'string' || !value) return null;
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
    } catch {
      return null;
    }
  }

  /** Agent-visible page address for a document whose credentials were filled. */
  safeFilledDocumentUrl(value: unknown): string {
    if (typeof value !== 'string' || !value) return '';
    try {
      const url = new URL(value);
      // Origin only: a path can carry an account identifier or a token after a credential fill.
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
    } catch {
      return '';
    }
  }

  /** Same canonical host and effective port; HTTPS grants never downgrade to HTTP. */
  matchesSite(savedValue: unknown, tabValue: unknown): boolean {
    const savedSite = this.sitePartsFrom(savedValue);
    const tabSite = this.sitePartsFrom(tabValue);
    return savedSite !== null && tabSite !== null && this.matchesSiteParts(savedSite, tabSite, false);
  }

  /** Human-owned credentials never downgrade from a saved HTTPS URI to HTTP. */
  matchesHumanLoginSite(savedValue: unknown, tabValue: unknown): boolean {
    const savedSite = this.sitePartsFrom(savedValue);
    const tabSite = this.sitePartsFrom(tabValue);
    return savedSite !== null && tabSite !== null && this.matchesSiteParts(savedSite, tabSite, true);
  }

  /** The method is closure-free so the page-side location guard uses this exact rule. */
  browserMatcherSource(): string {
    return `({${ Function.prototype.toString.call(this.matchesSiteParts) }}).matchesSiteParts`;
  }

  /** Missing and empty lists preserve legacy behavior; malformed values fail closed. */
  agentAllowListFrom(value: unknown): readonly string[] | null | undefined {
    if (value === undefined || (typeof value === 'string' && value.trim() === '')) return undefined;
    if (typeof value !== 'string') return null;
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) && parsed.every(agentId => typeof agentId === 'string')
        ? parsed
        : null;
    } catch {
      return null;
    }
  }

  /** The linked account's restrictions are an additional gate, never an item grant. */
  allowsLinkedHumanAutofill(properties: Record<string, string> | undefined, agentId: string): boolean {
    const allowList = this.agentAllowListFrom(properties?.agents);
    const rawStatus = properties?.connection_status;
    const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : rawStatus;
    return allowList !== null &&
      (!allowList?.length || (allowList.includes(agentId) && allowList.every(id => /^[A-Za-z0-9_.:-]{1,80}$/.test(id)))) &&
      properties?.llm_access !== 'none' && properties?.llm_access !== 'metadata' &&
      (status === undefined || status === '' || status === 'connected' || status === 'true');
  }

  /** Host and normalized port are compared identically in main and the page. */
  private matchesSiteParts(savedValue: unknown, tabValue: unknown, prohibitHttpsDowngrade: boolean): boolean {
    if (!savedValue || typeof savedValue !== 'object' || !tabValue || typeof tabValue !== 'object') return false;
    const saved = savedValue as Record<string, unknown>;
    const tab = tabValue as Record<string, unknown>;
    const savedIsWeb = saved.protocol === 'http:' || saved.protocol === 'https:';
    const tabIsWeb = tab.protocol === 'http:' || tab.protocol === 'https:';
    const downgrade = prohibitHttpsDowngrade && saved.protocol === 'https:' && tab.protocol === 'http:';
    return !downgrade && savedIsWeb && tabIsWeb && typeof saved.hostname === 'string' && typeof tab.hostname === 'string' &&
      typeof saved.port === 'string' && typeof tab.port === 'string' &&
      saved.hostname === tab.hostname && saved.port === tab.port;
  }
}
