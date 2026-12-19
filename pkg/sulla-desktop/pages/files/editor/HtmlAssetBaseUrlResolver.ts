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
  private static readonly ALLOWED_SCHEME_PREFIX = /^(?:sulla-files-preview|https?):\/\//i;
  private static readonly CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

  normalize(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed || HtmlAssetBaseUrlResolver.CONTROL_CHARS.test(trimmed)) return '';
    if (!HtmlAssetBaseUrlResolver.ALLOWED_SCHEME_PREFIX.test(trimmed)) return '';
    const cut = trimmed.search(/[?#]/);
    const candidate = cut >= 0 ? trimmed.slice(0, cut) : trimmed;
    if (candidate.includes('\\')) return '';
    const schemeEnd = candidate.indexOf('://') + 3;
    const pathStart = candidate.indexOf('/', schemeEnd);
    const authority = pathStart >= 0 ? candidate.slice(schemeEnd, pathStart) : candidate.slice(schemeEnd);
    if (!authority || authority.includes('@')) return '';
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return '';
    }
    if (
      !HtmlAssetBaseUrlResolver.ALLOWED_PROTOCOLS.includes(parsed.protocol)
      || !parsed.hostname
      || parsed.username
      || parsed.password
    ) {
      return '';
    }
    return candidate;
  }

  resolve(previewUrl: unknown): string {
    return this.normalize(previewUrl);
  }
}
