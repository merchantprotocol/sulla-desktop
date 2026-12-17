// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Utf8TruncationResult } from './TelemetryTypes';

/**
 * Truncates arbitrary strings to an exact UTF-8 byte budget without ever
 * splitting a UTF-16 surrogate pair or multi-byte UTF-8 sequence.
 */
export class Utf8ByteTruncator {
  /**
   * Truncates `input` so that `Buffer.byteLength(result.text, 'utf8') <= maxBytes`.
   *
   * When truncation occurs, sets a clear `truncationMarker` and appends it to
   * `text` whenever it fits inside `maxBytes`, while always keeping the final
   * `text` within `maxBytes` on a valid Unicode code-point boundary.
   */
  truncate(input: string, maxBytes: number): Utf8TruncationResult {
    const budget = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
    const totalBytes = Buffer.byteLength(input, 'utf8');

    if (totalBytes <= budget) {
      return {
        text:             input,
        returnedBytes:    totalBytes,
        totalBytes,
        truncated:        false,
        truncationMarker: null,
      };
    }

    if (budget === 0) {
      return {
        text:             '',
        returnedBytes:    0,
        totalBytes,
        truncated:        true,
        truncationMarker: this.formatMarker(0, totalBytes),
      };
    }

    const worstCaseMarker = this.formatMarker(budget, totalBytes);
    const worstCaseMarkerBytes = Buffer.byteLength(worstCaseMarker, 'utf8');

    if (worstCaseMarkerBytes <= budget) {
      let prefix = this.sliceToBytes(input, budget - worstCaseMarkerBytes);
      let marker = this.formatMarker(prefix.bytes, totalBytes);
      let markerBytes = Buffer.byteLength(marker, 'utf8');

      // If the formatted byte count used fewer digits, we may be able to fit
      // slightly more content, or if it ever exceeded budget, shrink once.
      if (prefix.bytes + markerBytes > budget) {
        prefix = this.sliceToBytes(input, Math.max(0, budget - markerBytes));
        marker = this.formatMarker(prefix.bytes, totalBytes);
        markerBytes = Buffer.byteLength(marker, 'utf8');
      }

      const text = `${ prefix.text }${ marker }`;
      return {
        text,
        returnedBytes:    prefix.bytes + markerBytes,
        totalBytes,
        truncated:        true,
        truncationMarker: marker,
      };
    }

    // Budget is smaller than the marker itself: return only valid UTF-8 prefix
    // bytes within budget and still expose the structured truncationMarker.
    const prefix = this.sliceToBytes(input, budget);
    return {
      text:             prefix.text,
      returnedBytes:    prefix.bytes,
      totalBytes,
      truncated:        true,
      truncationMarker: this.formatMarker(prefix.bytes, totalBytes),
    };
  }

  /**
   * Returns the longest prefix of `input` whose UTF-8 byte length does not
   * exceed `maxBytes`, always cutting on a Unicode code-point boundary.
   */
  sliceToBytes(input: string, maxBytes: number): { readonly text: string; readonly bytes: number } {
    const budget = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
    if (budget === 0 || input.length === 0) {
      return { text: '', bytes: 0 };
    }

    let offset = 0;
    let usedBytes = 0;

    while (offset < input.length) {
      const codePoint = input.codePointAt(offset);
      if (codePoint === undefined) break;

      const step = codePoint > 0xffff ? 2 : 1;
      const charBytes = this.utf8ByteLengthOfCodePoint(codePoint);

      if (usedBytes + charBytes > budget) {
        break;
      }

      usedBytes += charBytes;
      offset += step;
    }

    return {
      text:  input.slice(0, offset),
      bytes: usedBytes,
    };
  }

  /** Computes the UTF-8 encoded byte length of a single Unicode code point. */
  private utf8ByteLengthOfCodePoint(codePoint: number): number {
    if (codePoint <= 0x7f) return 1;
    if (codePoint <= 0x7ff) return 2;
    // Unpaired UTF-16 surrogates (0xD800..0xDFFF) are encoded as U+FFFD (3 bytes) by Buffer.
    if (codePoint <= 0xffff) return 3;
    return 4;
  }

  private formatMarker(shownBytes: number, totalBytes: number): string {
    return `... [truncated: showing ${ shownBytes } of ${ totalBytes } bytes]`;
  }
}
