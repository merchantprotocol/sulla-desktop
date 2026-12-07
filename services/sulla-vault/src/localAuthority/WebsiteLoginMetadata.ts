// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PublicSuffixPolicy } from './PublicSuffixPolicy.js';

/** Canonical website routing metadata shared by the agent and Desktop fill paths. */
export interface WebsiteLoginSiteParts {
  protocol: 'http:' | 'https:';
  hostname: string;
  port: string;
}

export class WebsiteLoginMetadata {
  constructor(private readonly suffixes = new PublicSuffixPolicy()) {}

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
   * matcher can be enforced with origin-only metadata. A Bitwarden `domain`
   * matcher is represented as its exact origin plus a safe HTTPS wildcard
   * directly below that host; this is intentionally narrower than Bitwarden's
   * registrable-domain matching. Path-based, `never`, and unknown rules are
   * excluded rather than widened.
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
      if (match === 'domain') {
        const wildcard = this.domainWildcardOrigin(uri);
        if (wildcard && !origins.includes(wildcard)) origins.push(wildcard);
      }
    }
    return origins;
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
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
      // Keep the trailing dot: URL host matching intentionally fails closed
      // between `example.test` and `example.test.`.
      return { protocol: url.protocol, hostname: url.hostname.toLowerCase(), port: url.port };
    } catch {
      return null;
    }
  }

  originFrom(value: unknown): string | null {
    const site = this.sitePartsFrom(value);
    return site ? `${ site.protocol }//${ site.hostname }${ site.port ? `:${ site.port }` : '' }` : null;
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
    return this.siteMatchFailureReason(savedValue, tabValue) === null;
  }

  /** Human-owned credentials never downgrade from a saved HTTPS URI to HTTP. */
  matchesHumanLoginSite(savedValue: unknown, tabValue: unknown): boolean {
    return this.siteMatchFailureReason(savedValue, tabValue, true) === null;
  }

  /** A human-readable refusal for the saved rule itself, used by vault/list. */
  savedSiteIssue(value: unknown): string | null {
    const saved = this.sitePartsFrom(value);
    if (!saved) return 'invalid saved site';
    const host = saved.hostname;
    if (!host.includes('*')) return this.isConcreteHost(host) ? null : 'invalid saved site';
    if (!host.startsWith('*.') || !this.isConcreteHost(host.slice(2), false)) return 'invalid wildcard pattern';
    if (saved.protocol !== 'https:') return 'http not allowed';
    return this.suffixes.registrableDomain(host.slice(2)) ? null : 'saved site is a wildcard over a public suffix';
  }

  /** Explain the same fail-closed decision made by matchesSite/matchesHumanLoginSite. */
  siteMatchFailureReason(savedValue: unknown, tabValue: unknown, prohibitHttpsDowngrade = false): string | null {
    const issue = this.savedSiteIssue(savedValue);
    if (issue) return issue;
    const saved = this.sitePartsFrom(savedValue)!;
    const tab = this.sitePartsFrom(tabValue);
    if (!tab || !this.isConcreteHost(tab.hostname)) return 'different host';
    if (saved.hostname.startsWith('*.')) {
      if (tab.protocol !== 'https:') return 'http not allowed';
      const base = saved.hostname.slice(2);
      if (!tab.hostname.endsWith(`.${ base }`) ||
          this.suffixes.registrableDomain(base) !== this.suffixes.registrableDomain(tab.hostname)) return 'different host';
    } else {
      if (prohibitHttpsDowngrade && saved.protocol === 'https:' && tab.protocol === 'http:') return 'http not allowed';
      if (saved.hostname !== tab.hostname) return 'different host';
    }
    return saved.port === tab.port ? null : 'port differs';
  }

  concreteOriginFrom(value: unknown): string | null {
    const parts = this.sitePartsFrom(value);
    return parts && this.isConcreteHost(parts.hostname) ? this.originFrom(value) : null;
  }

  /** Page guards receive concrete origins only. Never serialize wildcard authority. */
  browserMatcherSource(): string {
    return `({${ Function.prototype.toString.call(this.matchesConcreteParts) }}).matchesConcreteParts`;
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
  allowsLinkedAutofill(properties: Record<string, string> | undefined, agentId: string): boolean {
    const allowList = this.agentAllowListFrom(properties?.agents);
    const access = properties?.llm_access;
    const grantsAutofill = !properties || !Object.hasOwn(properties, 'llm_access') || access === 'autofill' || access === 'full';
    const rawStatus = properties?.connection_status;
    const status = typeof rawStatus === 'string' ? rawStatus.toLowerCase() : rawStatus;
    return allowList !== null &&
      (!allowList?.length || (allowList.includes(agentId) && allowList.every(id => /^[A-Za-z0-9_.:-]{1,80}$/.test(id)))) &&
      grantsAutofill &&
      (status === undefined || status === '' || status === 'connected' || status === 'true');
  }

  private isConcreteHost(host: string, allowTrailingDot = true): boolean {
    const name = allowTrailingDot && host.endsWith('.') ? host.slice(0, -1) : host;
    return !name.includes('*') && name.split('.').every(Boolean);
  }

  /** Closure-free: browser callers receive normalized URL parts and require exact scheme, host and port. */
  private matchesConcreteParts(saved: WebsiteLoginSiteParts | null, tab: WebsiteLoginSiteParts | null): boolean {
    return !!saved && !!tab && (saved.protocol === 'https:' || saved.protocol === 'http:') &&
      typeof saved.hostname === 'string' && !saved.hostname.includes('*') &&
      saved.hostname.replace(/\.$/, '').split('.').every(Boolean) &&
      saved.protocol === tab.protocol && saved.hostname === tab.hostname && saved.port === tab.port;
  }

  private domainWildcardOrigin(value: unknown): string | null {
    const site = this.sitePartsFrom(value);
    if (!site || site.protocol !== 'https:' || site.hostname.includes('*')) return null;
    const candidate = `${ site.protocol }//*.${ site.hostname }${ site.port ? `:${ site.port }` : '' }`;
    return this.savedSiteIssue(candidate) ? null : candidate;
  }
}
