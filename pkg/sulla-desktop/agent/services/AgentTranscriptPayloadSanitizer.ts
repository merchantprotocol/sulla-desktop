// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface SanitizedTranscriptPayload {
  value: unknown;
  truncated: boolean;
  originalBytes: number;
}

export interface SanitizedTranscriptLine {
  base64: string;
  truncated: boolean;
  originalBytes: number;
}

export interface MediaOmissionResult {
  value: unknown;
  omitted: boolean;
}

/**
 * Removes bulky binary/output strings from transcript events.
 *
 * `omitMedia` is the direct-writer path: it keeps every event in full and only
 * replaces inline media (data: URIs and long raw base64 blobs) with a short
 * marker, so Postgres holds the complete prompt and tool results. The capped
 * `sanitizeEvent` path is kept for the one-time legacy JSONL importer only.
 */
export class AgentTranscriptPayloadSanitizer {
  /** Strings shorter than this are never checked for raw base64 media. */
  static readonly RAW_BASE64_MIN_BYTES = 24 * 1024;

  constructor(private readonly maxBytes = 32 * 1024) {}

  /**
   * Returns the event with inline media omitted and nothing else changed.
   * Unchanged branches keep their original references, so the common case
   * (no media) costs one walk and no copies.
   */
  omitMedia(value: unknown): MediaOmissionResult {
    let omitted = false;
    const result = this.omitMediaValue(value, () => { omitted = true });
    return { value: result, omitted };
  }

  sanitizeEvent(value: unknown): SanitizedTranscriptPayload {
    let source: string;
    try {
      source = JSON.stringify(value) ?? 'null';
    } catch {
      source = '';
    }
    const originalBytes = Buffer.byteLength(source, 'utf8');
    let truncated = false;
    const cleaned = this.clean(value, () => { truncated = true });
    let serialized: string;
    try {
      serialized = JSON.stringify(cleaned) ?? 'null';
    } catch {
      serialized = 'null';
      truncated = true;
    }

    if (Buffer.byteLength(serialized, 'utf8') > this.maxBytes) {
      truncated = true;
      const sourceEvent = value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
      const compact: Record<string, unknown> = {
        _transcript_storage: { truncated: true, original_byte_size: originalBytes },
      };
      for (const key of ['type', 'ts', 'role']) {
        const field = sourceEvent[key];
        if (typeof field === 'string' && Buffer.byteLength(field, 'utf8') <= 256) compact[key] = field;
      }
      serialized = JSON.stringify(compact);
      return { value: JSON.parse(serialized), truncated, originalBytes };
    }
    return { value: JSON.parse(serialized), truncated, originalBytes };
  }

  sanitizeMalformedLine(rawLineBase64: string): SanitizedTranscriptLine {
    const bytes = Buffer.from(rawLineBase64, 'base64');
    const maxEncodedBytes = Math.max(4, Math.floor(this.maxBytes / 2 / 4) * 4);
    if (rawLineBase64.length <= maxEncodedBytes) {
      return { base64: rawLineBase64, truncated: false, originalBytes: bytes.length };
    }
    return {
      base64: rawLineBase64.slice(0, maxEncodedBytes),
      truncated: true,
      originalBytes: bytes.length,
    };
  }

  private clean(value: unknown, onTruncate: () => void): unknown {
    if (typeof value === 'string') {
      const byteSize = Buffer.byteLength(value, 'utf8');
      const marker = this.mediaMarker(value, byteSize > this.maxBytes * 3 / 4);
      if (marker !== null) {
        onTruncate();
        return marker;
      }
      if (byteSize > this.maxBytes * 3 / 4) {
        onTruncate();
        return `[tool output truncated; original_byte_size=${ byteSize }]`;
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(item => this.clean(item, onTruncate));
    if (value && typeof value === 'object') {
      const output: Record<string, unknown> = Object.create(null);
      for (const [key, item] of Object.entries(value)) {
        output[key] = this.clean(item, onTruncate);
      }
      return output;
    }
    return value;
  }

  private omitMediaValue(value: unknown, onOmit: () => void): unknown {
    if (typeof value === 'string') {
      const marker = this.mediaMarker(value, Buffer.byteLength(value, 'utf8') >= AgentTranscriptPayloadSanitizer.RAW_BASE64_MIN_BYTES);
      if (marker === null) return value;
      onOmit();
      return marker;
    }
    if (Array.isArray(value)) {
      let copy: unknown[] | null = null;
      for (let index = 0; index < value.length; index += 1) {
        const item = this.omitMediaValue(value[index], onOmit);
        if (item !== value[index] && !copy) copy = value.slice(0, index);
        if (copy) copy.push(item);
      }
      return copy ?? value;
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value);
      let copy: Record<string, unknown> | null = null;
      for (let index = 0; index < entries.length; index += 1) {
        const [key, item] = entries[index];
        const cleaned = this.omitMediaValue(item, onOmit);
        if (cleaned !== item && !copy) {
          copy = {};
          for (let prior = 0; prior < index; prior += 1) copy[entries[prior][0]] = entries[prior][1];
        }
        if (copy) copy[key] = cleaned;
      }
      return copy ?? value;
    }
    return value;
  }

  /** The replacement marker for an inline media string, or null when it is not media. */
  private mediaMarker(value: string, checkRawBase64: boolean): string | null {
    if (/^data:[^,]*;base64,/i.test(value)) {
      const encodedPayload = value.slice(value.indexOf(',') + 1);
      const padding = encodedPayload.endsWith('==') ? 2 : encodedPayload.endsWith('=') ? 1 : 0;
      const originalPayloadBytes = Math.max(0, Math.floor(encodedPayload.length * 3 / 4) - padding);
      const mimeType = value.slice('data:'.length, value.indexOf(';')).toLowerCase();
      const label = mimeType.startsWith('image/') ? 'image' : 'media';
      return `[${ label } omitted; original_byte_size=${ originalPayloadBytes }]`;
    }
    if (checkRawBase64 && this.isLikelyBase64Payload(value)) {
      return `[base64 payload omitted; original_byte_size=${ Buffer.byteLength(value, 'utf8') }]`;
    }
    return null;
  }

  private isLikelyBase64Payload(value: string): boolean {
    // Ordinary prose and low-entropy tool output can use only base64 alphabet characters
    // (for example, a repeated "x"). Treat only long, unbroken, varied strings as
    // probable raw encodings; explicit media data URIs are handled above.
    if (/\s/.test(value) || value.length % 4 !== 0 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return false;

    const sample = value.slice(0, 4096);
    const frequencies = new Map<string, number>();
    for (const character of sample) frequencies.set(character, (frequencies.get(character) ?? 0) + 1);
    if (frequencies.size < 12) return false;

    let entropy = 0;
    for (const count of frequencies.values()) {
      const probability = count / sample.length;
      entropy -= probability * Math.log2(probability);
    }
    return entropy >= 4.5;
  }
}
