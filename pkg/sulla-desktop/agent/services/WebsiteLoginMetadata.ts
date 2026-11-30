// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Canonicalizes safe routing metadata shared by list, selection, and main-process fill gates. */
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
