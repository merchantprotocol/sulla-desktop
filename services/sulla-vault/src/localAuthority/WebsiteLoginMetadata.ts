// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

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

  /** Returns a stable alternate handle if an integration account occupies the default one. */
  uniqueAccountIdForHumanItem(itemId: unknown, occupiedAccountIds: ReadonlySet<string>): string | null {
    const accountId = this.accountIdForHumanItem(itemId);
    if (!accountId || !occupiedAccountIds.has(accountId)) return accountId;
    const suffix = (itemId as string).replaceAll('-', '').toLowerCase();
    const candidate = `${ accountId }-h${ suffix }`;
    if (!occupiedAccountIds.has(candidate)) return candidate;
    let sequence = 2;
    while (occupiedAccountIds.has(`${ candidate }-${ sequence }`)) sequence++;
    return `${ candidate }-${ sequence }`;
  }

  /** Returns the UUID for a base or collision-safe handle minted for a human Login. */
  humanItemIdFromAccountId(accountId: unknown): string | null {
    if (typeof accountId !== 'string') return null;
    const match = /^item-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-h([0-9a-f]{32})(?:-(?:[2-9]|[1-9][0-9]+))?)?$/i.exec(accountId);
    if (match?.[2] && !match[1].replaceAll('-', '').toLowerCase().startsWith(match[2].toLowerCase())) return null;
    return match?.[1]?.toLowerCase() ?? null;
  }

  isAccountIdForHumanItem(itemId: string, accountId: string): boolean {
    return this.humanItemIdFromAccountId(accountId) === itemId.toLowerCase();
  }

  isHumanItemAccountId(accountId: unknown): boolean {
    return this.humanItemIdFromAccountId(accountId) !== null;
  }

  /**
   * Canonical, unique http(s) origins from encrypted Login URIs whose saved
   * matcher can be enforced with origin-only metadata. A Bitwarden `domain`
   * matcher is represented as its exact origin plus an HTTPS wildcard directly
   * below that host. Path-based, `never`, and unknown rules are excluded rather
   * than widened.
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

  /** Human logins fill only over https, or plain http to a loopback host (shared by Desktop fill and vault listing). */
  allowsHumanFillTransport(url: unknown): boolean {
    const site = this.sitePartsFrom(url);
    if (!site) return false;
    if (site.protocol === 'https:') return true;
    const host = site.hostname.toLowerCase();
    return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);
  }

  sitePartsFrom(value: unknown): WebsiteLoginSiteParts | null {
    if (typeof value !== 'string' || !value) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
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
    return null;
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
      if (!tab.hostname.endsWith(`.${ base }`)) return 'different host';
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

  private isConcreteHost(host: string, allowTrailingDot = true): boolean {
    const name = allowTrailingDot && host.endsWith('.') ? host.slice(0, -1) : host;
    return !name.includes('*') && name.split('.').every(Boolean);
  }

  /** Closure-free: browser callers require matching host/port and the same scheme or an HTTP-to-HTTPS upgrade. */
  private matchesConcreteParts(saved: WebsiteLoginSiteParts | null, tab: WebsiteLoginSiteParts | null): boolean {
    const protocolMatches = !!saved && !!tab && (saved.protocol === tab.protocol || (saved.protocol === 'http:' && tab.protocol === 'https:'));
    return protocolMatches && !!saved && !!tab && (saved.protocol === 'https:' || saved.protocol === 'http:') &&
      typeof saved.hostname === 'string' && !saved.hostname.includes('*') &&
      saved.hostname.replace(/\.$/, '').split('.').every(Boolean) &&
      saved.hostname === tab.hostname && saved.port === tab.port;
  }

  private domainWildcardOrigin(value: unknown): string | null {
    const site = this.sitePartsFrom(value);
    if (!site || site.protocol !== 'https:' || site.hostname.includes('*')) return null;
    const candidate = `${ site.protocol }//*.${ site.hostname }${ site.port ? `:${ site.port }` : '' }`;
    return this.savedSiteIssue(candidate) ? null : candidate;
  }
}
