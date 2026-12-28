// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Makes failure text safe to persist in workflow checkpoints, events and
 * digests: redacts credentials and tokens, then bounds the length.
 */
export class FailureMessageSanitizer {
  private static readonly ELLIPSIS = '…';

  constructor(private readonly maxChars = 500) {}

  sanitize(value: unknown): string {
    const text = this.toText(value);
    const redacted = text
      // user:password@ in URLs
      .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1[REDACTED]@')
      // Authorization headers (scheme + credential)
      .replace(/(\bauthorization["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token|Digest)\s+)?[^"'\s,;}\]]+/gi, '$1[REDACTED]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
      // JWTs
      .replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED]')
      // Well-known provider token formats
      .replace(/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[abprse]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|glpat-[A-Za-z0-9_-]{8,})/g, '[REDACTED]')
      // key=value / "key": "value" pairs naming a secret
      .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|token|password|passwd|pwd|secret|credential|cookie)["']?\s*[:=]\s*["']?)[^"'\s,;}\]]+/gi, '$1[REDACTED]');

    return this.truncate(redacted.trim());
  }

  private truncate(text: string): string {
    if (text.length <= this.maxChars) return text;

    return `${ text.slice(0, Math.max(0, this.maxChars - FailureMessageSanitizer.ELLIPSIS.length)) }${ FailureMessageSanitizer.ELLIPSIS }`;
  }

  private toText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.message;
    if (value === undefined || value === null) return '';
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
}
