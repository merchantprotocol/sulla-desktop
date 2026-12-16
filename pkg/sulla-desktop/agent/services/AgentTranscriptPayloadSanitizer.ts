// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface MediaOmissionResult {
  value: unknown;
  omitted: boolean;
}

/**
 * Replaces inline media in transcript events with a short marker.
 *
 * Every Postgres transcript path (the direct writer and the one-time legacy
 * importer) keeps each event in full and only replaces inline media (data:
 * URIs and long raw base64 blobs) with a short marker, so Postgres holds the
 * complete prompt and tool results. Nothing else is cut.
 */
export class AgentTranscriptPayloadSanitizer {
  /** Strings shorter than this are never checked for raw base64 media. */
  static readonly RAW_BASE64_MIN_BYTES = 24 * 1024;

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
