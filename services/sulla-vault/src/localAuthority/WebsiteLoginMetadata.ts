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

  /** Same canonical host and effective port; HTTP and HTTPS are both permitted. */
  matchesSite(savedValue: unknown, tabValue: unknown): boolean {
    const savedSite = this.sitePartsFrom(savedValue);
    const tabSite = this.sitePartsFrom(tabValue);
    return savedSite !== null && tabSite !== null && this.matchesSiteParts(savedSite, tabSite);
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
  private matchesSiteParts(savedValue: unknown, tabValue: unknown): boolean {
    if (!savedValue || typeof savedValue !== 'object' || !tabValue || typeof tabValue !== 'object') return false;
    const saved = savedValue as Record<string, unknown>;
    const tab = tabValue as Record<string, unknown>;
    const savedIsWeb = saved.protocol === 'http:' || saved.protocol === 'https:';
    const tabIsWeb = tab.protocol === 'http:' || tab.protocol === 'https:';
    return savedIsWeb && tabIsWeb && typeof saved.hostname === 'string' && typeof tab.hostname === 'string' &&
      typeof saved.port === 'string' && typeof tab.port === 'string' &&
      saved.hostname === tab.hostname && saved.port === tab.port;
  }
}
