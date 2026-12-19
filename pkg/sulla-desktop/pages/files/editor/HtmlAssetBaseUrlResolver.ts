// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Validates and normalizes HTML asset base URLs using a strict scheme allowlist while preserving
 * percent-encoding, nested paths, and trailing slashes across Node/jsdom and Chromium.
 */
export class HtmlAssetBaseUrlResolver {
  private static readonly ALLOWED_PROTOCOLS: readonly string[] = [
    'sulla-files-preview:',
    'https:',
    'http:',
  ];
  private static readonly CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

  normalize(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || HtmlAssetBaseUrlResolver.CONTROL_CHARS.test(trimmed)) return '';
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return '';
    }
    if (!HtmlAssetBaseUrlResolver.ALLOWED_PROTOCOLS.includes(parsed.protocol) || !parsed.hostname) {
      return '';
    }
    const cut = trimmed.search(/[?#]/);
    return cut >= 0 ? trimmed.slice(0, cut) : trimmed;
  }

  resolve(previewUrl: unknown): string {
    return this.normalize(previewUrl);
  }
}
