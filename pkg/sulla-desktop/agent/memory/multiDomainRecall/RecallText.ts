// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Shared validation and escaping policy for untrusted stored/query text. */
export class RecallText {
  static sanitize(value: unknown, maxCharacters: number): string {
    if (typeof value !== 'string') return '';
    const normalized = value
      .normalize('NFKC')
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    return RecallText.truncate(normalized, maxCharacters);
  }

  static tokens(value: string, maxTokens = 64): string[] {
    const tokens = value.toLowerCase().match(/[\p{L}\p{N}]{2,40}/gu) ?? [];
    return tokens.slice(0, maxTokens);
  }

  static termFrequency(value: string): Map<string, number> {
    const frequencies = new Map<string, number>();
    for (const token of RecallText.tokens(value, 512)) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    return frequencies;
  }

  static escapeXml(value: string): string {
    const xmlSafe = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\uFFFE\uFFFF]/gu, '\uFFFD');
    return xmlSafe.replace(/[&<>"']/gu, character => {
      switch (character) {
        case '&': return '&amp;';
        case '<': return '&lt;';
        case '>': return '&gt;';
        case '"': return '&quot;';
        default: return '&apos;';
      }
    });
  }

  static truncate(value: string, maxCharacters: number): string {
    if (maxCharacters <= 0) return '';
    const points = Array.from(value);
    if (points.length <= maxCharacters) return value;
    const prefix = points.slice(0, maxCharacters).join('');
    const boundary = prefix.lastIndexOf(' ');
    return `${ (boundary > maxCharacters * 0.55 ? prefix.slice(0, boundary) : prefix).trimEnd() }…`;
  }
}
