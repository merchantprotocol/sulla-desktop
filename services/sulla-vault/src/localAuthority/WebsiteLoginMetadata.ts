// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Canonical website routing metadata shared by the agent and Desktop fill paths. */
export class WebsiteLoginMetadata {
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
    if (typeof savedValue !== 'string' || !savedValue || typeof tabValue !== 'string' || !tabValue) return false;
    try {
      const saved = new URL(savedValue);
      const tab = new URL(tabValue);
      const savedIsWeb = saved.protocol === 'http:' || saved.protocol === 'https:';
      const tabIsWeb = tab.protocol === 'http:' || tab.protocol === 'https:';
      return savedIsWeb && tabIsWeb && saved.hostname === tab.hostname && saved.port === tab.port;
    } catch {
      return false;
    }
  }

  /** The method is closure-free so the page-side navigation guard uses this exact rule. */
  browserMatcherSource(): string {
    return `({${ Function.prototype.toString.call(this.matchesSite) }}).matchesSite`;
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
}
