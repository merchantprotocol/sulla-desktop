// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Removes credential-like values and local paths before free text enters a plugin bridge DTO. */
export class PluginBridgeRedactor {
  private static readonly SCAN_EXTRA_CHARS = 2048;

  private readonly secretPatterns: readonly RegExp[] = [
    /\bBearer\s+[A-Za-z0-9._~+\/-]{12,}={0,2}/gi,
    /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})\b/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    /(?<![A-Za-z0-9])(?:[a-f0-9]{32,}|[A-Za-z0-9+/_-]{40,}={0,2})(?![A-Za-z0-9])/gi,
  ];

  private readonly pathPatterns: readonly RegExp[] = [
    /(["'])(?:\/(?:Users|home|root|tmp|var|private|mnt|opt|System|Applications|Volumes|etc|usr)\/[^"'\r\n]+|[A-Z]:\\[^"'\r\n]+)\1/gi,
    /(?:\/(?:Users|home|root|tmp|var|private|mnt|opt|System|Applications|Volumes|etc|usr)\/|[A-Z]:\\)[^\s"'<>]*/gi,
    /(?<![A-Za-z0-9:/])\/(?:[^\s"'<>/]+\/)*[^\s"'<>/]+/g,
  ];

  redact(value: unknown, maxLength = 500): string {
    if (typeof value !== 'string') return '';
    const limit = Math.max(0, Math.floor(maxLength));
    let text = value.slice(0, limit + PluginBridgeRedactor.SCAN_EXTRA_CHARS);
    for (const pattern of this.secretPatterns) text = text.replace(pattern, '[redacted]');
    for (const pattern of this.pathPatterns) text = text.replace(pattern, '[redacted]');
    return text.slice(0, limit);
  }
}
