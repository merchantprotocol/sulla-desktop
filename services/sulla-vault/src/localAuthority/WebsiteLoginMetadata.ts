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
  /** Base namespaced handle for a human Login; collision variants append a stable item-id suffix. */
  accountIdForHumanItem(itemId: unknown): string | null {
    return typeof itemId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(itemId)
      ? `item-${ itemId.toLowerCase() }`
      : null;
  }

  /** Returns a stable alternate handle if an integration account already occupies the default one. */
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

  /** Returns the UUID for a base or collision-safe human Login handle. */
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
