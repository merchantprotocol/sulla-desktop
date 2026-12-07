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

  /** A human-readable refusal for the saved rule itself, used by vault/list. */
  savedSiteIssue(value: unknown): string | null {
    const saved = this.sitePartsFrom(value);
    if (!saved || !saved.hostname.includes('*')) return null;
    const host = saved.hostname.toLowerCase();
    if (!host.startsWith('*.') || host.indexOf('*', 1) !== -1 || host.slice(2).split('.').some(label => !label)) {
      return 'invalid wildcard pattern';
    }
    if (saved.protocol !== 'https:') return 'http not allowed';
    const base = host.slice(2);
    const probeMatches = this.matchesSiteParts(saved, {
      protocol: 'https:', hostname: `wildcard-probe.${ base }`, port: saved.port,
    }, false);
    return probeMatches ? null : 'saved site is a wildcard over a public suffix';
  }

  /** Explain the same fail-closed decision made by matchesSite/matchesHumanLoginSite. */
  siteMatchFailureReason(savedValue: unknown, tabValue: unknown, prohibitHttpsDowngrade = false): string | null {
    const saved = this.sitePartsFrom(savedValue);
    const tab = this.sitePartsFrom(tabValue);
    if (!saved || !tab) return 'different host';
    const savedHost = saved.hostname.toLowerCase();
    const tabHost = tab.hostname.toLowerCase();
    const wildcard = savedHost.includes('*');
    if (wildcard) {
      const issue = this.savedSiteIssue(savedValue);
      if (issue) return issue;
      if (saved.protocol !== 'https:' || tab.protocol !== 'https:') return 'http not allowed';
      const base = savedHost.slice(2);
      if (tabHost === base || !tabHost.endsWith(`.${ base }`)) return 'different host';
      if ((saved.port || '443') !== (tab.port || '443')) return 'port differs';
      return null;
    }
    if (prohibitHttpsDowngrade && saved.protocol === 'https:' && tab.protocol === 'http:') return 'http not allowed';
    if (savedHost !== tabHost) return 'different host';
    return saved.port === tab.port ? null : 'port differs';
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

  /** Host and normalized port are compared identically in main and the page. */
  private matchesSiteParts(savedValue: unknown, tabValue: unknown, prohibitHttpsDowngrade: boolean): boolean {
    if (!savedValue || typeof savedValue !== 'object' || !tabValue || typeof tabValue !== 'object') return false;
    const saved = savedValue as Record<string, unknown>;
    const tab = tabValue as Record<string, unknown>;
    const savedIsWeb = saved.protocol === 'http:' || saved.protocol === 'https:';
    const tabIsWeb = tab.protocol === 'http:' || tab.protocol === 'https:';
    if (!savedIsWeb || !tabIsWeb || typeof saved.hostname !== 'string' || typeof tab.hostname !== 'string' ||
        typeof saved.port !== 'string' || typeof tab.port !== 'string') return false;

    const savedHost = saved.hostname.toLowerCase();
    const tabHost = tab.hostname.toLowerCase();
    if (prohibitHttpsDowngrade && saved.protocol === 'https:' && tab.protocol === 'http:') return false;
    if (!savedHost.includes('*')) return savedHost === tabHost && saved.port === tab.port;

    // Only a literal leading '*.' label is a wildcard. It is HTTPS-only,
    // matches subdomains (not the apex), and is refused over common public
    // and multi-tenant suffixes. This method is serialized into the page, so
    // all helpers and data intentionally live inside its closure-free body.
    if (!savedHost.startsWith('*.') || savedHost.indexOf('*', 1) !== -1 || tabHost.includes('*') ||
        savedHost.endsWith('.') || tabHost.endsWith('.')) return false;
    if (saved.protocol !== 'https:' || tab.protocol !== 'https:') return false;
    const base = savedHost.slice(2);
    const labels = base.split('.');
    if (labels.length < 2 || labels.some(label => !label)) return false;
    const publicSuffixes = [
      'ac.uk', 'co.uk', 'gov.uk', 'ltd.uk', 'me.uk', 'net.uk', 'org.uk', 'plc.uk', 'sch.uk',
      'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
      'ac.nz', 'co.nz', 'govt.nz', 'net.nz', 'org.nz', 'school.nz',
      'ac.jp', 'co.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp', 'ne.jp', 'or.jp',
      'com.br', 'edu.br', 'gov.br', 'net.br', 'org.br',
      'ac.in', 'co.in', 'edu.in', 'firm.in', 'gen.in', 'gov.in', 'ind.in', 'mil.in', 'net.in', 'org.in', 'res.in',
      'ac.kr', 'co.kr', 'go.kr', 'ne.kr', 'or.kr', 're.kr',
      'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
      'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
      'com.sg', 'edu.sg', 'gov.sg', 'net.sg', 'org.sg', 'per.sg',
      'com.my', 'edu.my', 'gov.my', 'net.my', 'org.my',
      'com.mx', 'edu.mx', 'gob.mx', 'net.mx', 'org.mx',
      'com.tr', 'edu.tr', 'gov.tr', 'net.tr', 'org.tr',
      'ac.il', 'co.il', 'gov.il', 'muni.il', 'net.il', 'org.il',
      'com.tw', 'edu.tw', 'gov.tw', 'idv.tw', 'net.tw', 'org.tw',
      'co.za', 'edu.za', 'gov.za', 'net.za', 'org.za',
      'com.ar', 'edu.ar', 'gov.ar', 'net.ar', 'org.ar',
      'com.ph', 'edu.ph', 'gov.ph', 'net.ph', 'org.ph',
      'com.vn', 'edu.vn', 'gov.vn', 'net.vn', 'org.vn',
      'com.pk', 'edu.pk', 'gov.pk', 'net.pk', 'org.pk',
      'com.bd', 'edu.bd', 'gov.bd', 'net.bd', 'org.bd',
      'com.ng', 'edu.ng', 'gov.ng', 'net.ng', 'org.ng',
      'com.eg', 'edu.eg', 'gov.eg', 'net.eg', 'org.eg',
      'blogspot.com', 'github.io', 'gitlab.io', 'bitbucket.io', 'vercel.app', 'netlify.app',
      'herokuapp.com', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com', 'appspot.com',
      'azurewebsites.net', 'cloudfront.net', 'onrender.com', 'fly.dev', 'ngrok.io', 'ngrok-free.app',
      'repl.co', 'glitch.me', 's3.amazonaws.com', 'storage.googleapis.com', 'readthedocs.io',
      'pythonanywhere.com', 'railway.app', 'surge.sh', 'vercel.sh', 'now.sh',
    ];
    if (publicSuffixes.includes(base) || !tabHost.endsWith(`.${ base }`)) return false;
    // URL normalizes explicit :443 to an empty port; accept either representation.
    return (saved.port || '443') === (tab.port || '443');
  }

  private domainWildcardOrigin(value: unknown): string | null {
    const site = this.sitePartsFrom(value);
    if (!site || site.protocol !== 'https:' || site.hostname.includes('*')) return null;
    const candidate = `${ site.protocol }//*.${ site.hostname }${ site.port ? `:${ site.port }` : '' }`;
    return this.savedSiteIssue(candidate) ? null : candidate;
  }
}
