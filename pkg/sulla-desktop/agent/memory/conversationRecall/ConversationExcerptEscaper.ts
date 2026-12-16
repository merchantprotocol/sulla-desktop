// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface EscapedConversationExcerpt {
  readonly content: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

/** Escapes transcript text and clips only at Unicode code-point boundaries. */
export class ConversationExcerptEscaper {
  private readonly encoder = new TextEncoder();

  escapeWithinByteLimit(content: string, byteLimit: number): EscapedConversationExcerpt {
    let escapedContent = '';
    let bytes = 0;
    let truncated = false;

    for (const codePoint of content) {
      const escaped = this.escapeCodePoint(codePoint);
      const escapedBytes = this.encoder.encode(escaped).byteLength;
      if (bytes + escapedBytes > byteLimit) {
        truncated = true;
        break;
      }
      escapedContent += escaped;
      bytes += escapedBytes;
    }

    return { content: escapedContent, bytes, truncated };
  }

  private escapeCodePoint(codePoint: string): string {
    switch (codePoint) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return codePoint;
    }
  }
}
