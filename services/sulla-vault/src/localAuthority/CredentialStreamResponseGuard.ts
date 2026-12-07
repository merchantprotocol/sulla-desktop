// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TextDecoder } from 'node:util';

import { MAX_CREDENTIAL_RESPONSE_FRAME_BYTES } from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { CredentialDeltaHoldback, type CredentialDeltaKind } from './CredentialDeltaHoldback.js';

export type CredentialStreamFormat = 'json' | 'text' | 'ndjson' | 'event-stream';

/** Decodes only bounded UTF-8 response forms and scrubs structured values before output. */
export class CredentialStreamResponseGuard {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private readonly matcher?: CredentialTextMatcher;
  private readonly decodedDeltas?: CredentialDeltaHoldback;
  private readonly variants: readonly string[];
  private jsonBuffer?: Buffer;
  private jsonLength = 0;
  private pendingFrame = '';
  private inspectedBytes = 0;

  constructor(
    private readonly secrets: readonly string[],
    private readonly format: CredentialStreamFormat,
    private readonly maxBytes: number,
    private readonly maxFrameBytes = MAX_CREDENTIAL_RESPONSE_FRAME_BYTES,
  ) {
    this.variants = BrokerCredentialFields.responseCredentialVariants(secrets);
    if (format === 'json') this.jsonBuffer = Buffer.allocUnsafe(maxBytes);
    // Emitted event-stream/NDJSON frames always end in a line break, so only a variant that itself
    // contains a line break can straddle two emitted frames. Keep the rolling matcher for those.
    else if (format === 'text' || this.variants.some(variant => /[\r\n]/.test(variant))) {
      this.matcher = new CredentialTextMatcher(secrets);
    }
    if (format === 'event-stream') {
      const longestVariantBytes = Math.max(0, ...this.variants.map(variant => Buffer.byteLength(variant, 'utf8')));
      // One response-wide budget counts held frames plus all three assembled-stream suffixes.
      this.decodedDeltas = new CredentialDeltaHoldback(
        this.variants,
        maxFrameBytes + longestVariantBytes,
        128,
        checkName => this.unsupported('Credential-bearing decoded delta exceeded the pending inspection bound', checkName),
      );
    }
  }

  push(chunk: Buffer): Buffer[] {
    this.inspectedBytes += chunk.byteLength;
    if (this.inspectedBytes > this.maxBytes) throw this.unsupported('Credential-bearing response exceeded the inspection bound', 'response_size_limit');
    if (this.format === 'json') {
      if (!this.jsonBuffer || this.jsonLength + chunk.byteLength > this.jsonBuffer.byteLength) {
        throw this.unsupported('Credential-bearing response exceeded the inspection bound', 'json_buffer_limit');
      }
      chunk.copy(this.jsonBuffer, this.jsonLength);
      this.jsonLength += chunk.byteLength;
      return [];
    }
    let decoded: string;
    try { decoded = this.decoder.decode(chunk, { stream: true }); }
    catch { throw this.unsupported('Credential-bearing response is not valid UTF-8', 'invalid_utf8_chunk'); }
    if (!decoded) return [];
    if (this.format === 'text') return this.scan(decoded);
    this.pendingFrame += decoded;
    const output = this.format === 'ndjson' ? this.consumeNdjson(false) : this.consumeEventStream(false);
    if (Buffer.byteLength(this.pendingFrame, 'utf8') > this.maxFrameBytes) {
      throw this.unsupported('Credential-bearing response frame exceeded the inspection bound', 'frame_size_limit');
    }
    return output;
  }

  finish(): Buffer[] {
    if (this.format === 'json') {
      let raw: string;
      try { raw = this.decoder.decode(this.jsonBuffer?.subarray(0, this.jsonLength)); }
      catch { this.releaseJsonBuffer(); throw this.unsupported('Credential-bearing response is not valid UTF-8', 'invalid_utf8_body'); }
      this.releaseJsonBuffer();
      if (!raw) return [];
      let scrubbed: string;
      try { scrubbed = BrokerCredentialFields.scrubJsonResponse(raw, this.secrets, this.maxBytes); }
      catch { throw this.unsupported('Credential-bearing JSON response could not be inspected safely', 'json_response_inspection'); }
      // The complete bounded body is decoded and scrubbed once, so chunk boundaries are immaterial.
      // BrokerResponseStreamScanner relays this approved buffer directly without retaining a second copy.
      return [Buffer.from(scrubbed, 'utf8')];
    }
    let finalText: string;
    try { finalText = this.decoder.decode(); }
    catch { throw this.unsupported('Credential-bearing response ended with invalid UTF-8', 'invalid_utf8_body'); }
    if (this.format === 'text') return [...this.scan(finalText), ...this.flushMatcher()];
    this.pendingFrame += finalText;
    const frames = this.format === 'ndjson' ? this.consumeNdjson(true) : this.consumeEventStream(true);
    return [...frames, ...this.flushDecodedDeltas(), ...this.flushMatcher()];
  }

  private consumeNdjson(final: boolean): Buffer[] {
    const output: Buffer[] = [];
    let newline: number;
    while ((newline = this.pendingFrame.indexOf('\n')) >= 0) {
      const line = this.pendingFrame.slice(0, newline).replace(/\r$/, '');
      this.pendingFrame = this.pendingFrame.slice(newline + 1);
      output.push(...this.scanJsonLine(line, '\n'));
    }
    if (final && this.pendingFrame.length) {
      output.push(...this.scanJsonLine(this.pendingFrame, ''));
      this.pendingFrame = '';
    }
    return output;
  }

  private scanJsonLine(line: string, ending: string): Buffer[] {
    if (!line.trim()) return this.emitFrame(`${ line }${ ending }`);
    if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) throw this.unsupported('Credential-bearing JSON frame exceeded the inspection bound', 'json_frame_size_limit');
    let safe: string;
    try { safe = BrokerCredentialFields.scrubJsonResponse(line, this.secrets, this.maxFrameBytes); }
    catch { throw this.unsupported('Credential-bearing JSON frame could not be inspected safely', 'json_frame_inspection'); }
    return this.emitFrame(`${ safe }${ ending }`);
  }

  private consumeEventStream(final: boolean): Buffer[] {
    const output: Buffer[] = [];
    const delimiter = /\r?\n\r?\n/;
    let match: RegExpExecArray | null;
    while ((match = delimiter.exec(this.pendingFrame)) !== null) {
      const frame = this.pendingFrame.slice(0, match.index);
      const ending = match[0];
      this.pendingFrame = this.pendingFrame.slice(match.index + ending.length);
      output.push(...this.scanEventFrame(frame, ending));
    }
    if (Buffer.byteLength(this.pendingFrame, 'utf8') > this.maxFrameBytes) {
      throw this.unsupported('Credential-bearing event frame exceeded the inspection bound', 'event_frame_size_limit');
    }
    if (final && this.pendingFrame.length) {
      output.push(...this.scanEventFrame(this.pendingFrame, '\n\n'));
      this.pendingFrame = '';
    }
    return output;
  }

  private scanEventFrame(frame: string, ending: string): Buffer[] {
    if (Buffer.byteLength(frame, 'utf8') > this.maxFrameBytes) throw this.unsupported('Credential-bearing event frame exceeded the inspection bound', 'event_frame_size_limit');
    const lines = frame.split(/\r?\n/);
    const eventName = lines.map(line => /^event:\s*(.*)$/.exec(line)?.[1]).find(value => value !== undefined);
    const dataValues: string[] = [];
    for (const line of lines) {
      const value = this.eventDataValue(line);
      if (value !== undefined) dataValues.push(value);
    }
    let safeData: string | undefined;
    let eventType = eventName ?? '';
    let decodedDelta: { kind: CredentialDeltaKind; text: string } | undefined;
    if (dataValues.length) {
      const data = dataValues.join('\n');
      if (data === '[DONE]') safeData = data;
      else if (BrokerCredentialFields.looksLikeJsonResponse(data)) {
        let inspectedData = data;
        let parsed: unknown;
        try { parsed = JSON.parse(data); }
        catch { /* The bounded structured validator below rejects malformed JSON. */ }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const payload = parsed as Record<string, unknown>;
          eventType = typeof payload.type === 'string' ? payload.type : eventType;
          decodedDelta = this.clientDecodedDelta(payload, eventType);
          try {
            if (decodedDelta) inspectedData = JSON.stringify(payload) ?? data;
            safeData = BrokerCredentialFields.scrubJsonResponse(inspectedData, this.secrets, this.maxFrameBytes);
          } catch { throw this.unsupported('Credential-bearing event JSON could not be inspected safely', 'event_json_inspection'); }
        } else {
          try { safeData = BrokerCredentialFields.scrubJsonResponse(inspectedData, this.secrets, this.maxFrameBytes); }
          catch { throw this.unsupported('Credential-bearing event JSON could not be inspected safely', 'event_json_inspection'); }
        }
      } else {
        if (BrokerCredentialFields.hasUnsupportedTextEncoding(data)) {
          throw this.unsupported('Credential-bearing event uses an unsupported text escape', 'unsupported_text_encoding');
        }
        safeData = BrokerCredentialFields.redact(data, [...this.secrets]);
      }
    }

    let insertedData = false;
    const safeLines: string[] = [];
    for (const line of lines) {
      const value = this.eventDataValue(line);
      if (value !== undefined) {
        if (insertedData) continue;
        insertedData = true;
        safeLines.push(...(safeData ?? '').split('\n').map((part, index) => `data:${ index === 0 ? ' ' : '' }${ part }`));
      } else {
        if (BrokerCredentialFields.hasUnsupportedTextEncoding(line)) {
          throw this.unsupported('Credential-bearing event uses an unsupported text escape', 'unsupported_text_encoding');
        }
        safeLines.push(BrokerCredentialFields.redact(line, [...this.secrets]));
      }
    }
    const safeFrame = `${ safeLines.join('\n') }${ ending }`;
    if (Buffer.byteLength(safeFrame, 'utf8') > this.maxFrameBytes) {
      throw this.unsupported('Credential-bearing event frame exceeded the inspection bound', 'event_frame_output_limit');
    }
    const currentFrame = Buffer.from(safeFrame, 'utf8');
    const readyFrames = eventType === 'error' && this.decodedDeltas
      ? [...this.decodedDeltas.flush(), currentFrame]
      : this.decodedDeltas?.push(currentFrame, decodedDelta) ?? [currentFrame];
    const output: Buffer[] = [];
    for (const readyFrame of readyFrames) {
      output.push(...this.emitFrame(readyFrame.toString('utf8')));
    }
    if (eventType === 'error') output.push(...this.flushMatcher());
    return output;
  }

  private clientDecodedDelta(payload: Record<string, unknown>, eventType: string): { kind: CredentialDeltaKind; text: string } | undefined {
    if (eventType !== 'content_block_delta' || !payload.delta || typeof payload.delta !== 'object' || Array.isArray(payload.delta)) return undefined;
    const delta = payload.delta as Record<string, unknown>;
    if (delta.type === 'text_delta' && typeof delta.text === 'string') return { kind: 'text', text: delta.text };
    if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') return { kind: 'partial_json', text: delta.partial_json };
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') return { kind: 'thinking', text: delta.thinking };
    return undefined;
  }

  private flushDecodedDeltas(): Buffer[] {
    if (!this.decodedDeltas) return [];
    return this.decodedDeltas.flush().flatMap(frame => this.emitFrame(frame.toString('utf8')));
  }

  private eventDataValue(line: string): string | undefined {
    const match = /^data(?::(.*))?$/.exec(line);
    if (!match) return undefined;
    const value = match[1] ?? '';
    return value.startsWith(' ') ? value.slice(1) : value;
  }

  private scan(value: string, rejectUnsupportedEncoding = true): Buffer[] {
    if (rejectUnsupportedEncoding && BrokerCredentialFields.hasUnsupportedTextEncoding(value)) {
      throw this.unsupported('Credential-bearing text uses an unsupported escape representation', 'unsupported_text_encoding');
    }
    const safe = this.matcher?.push(value, rejectUnsupportedEncoding) ?? '';
    return safe ? [Buffer.from(safe, 'utf8')] : [];
  }

  private flushMatcher(): Buffer[] {
    const safe = this.matcher?.finish() ?? '';
    return safe ? [Buffer.from(safe, 'utf8')] : [];
  }

  /**
   * A complete frame has already been fully inspected, so emit it now instead of holding its tail
   * for a later frame. The full-variant check matches the old matcher's guarantee within the frame;
   * secrets split across network chunks never reach here because incomplete frames stay pending, and a
   * variant can only span two emitted frames if it contains a line break (handled by the matcher).
   */
  private emitFrame(value: string): Buffer[] {
    // Line-break-bearing credentials need the rolling cross-frame matcher (and its holdback).
    if (this.matcher) return this.scan(value, false);
    if (this.variants.some(variant => value.includes(variant))) {
      throw new LocalVaultError('invalid_upstream_response', 502, 'Upstream response echoed a credential', 'upstream_echoed_credential', undefined, undefined, 'credential_echo');
    }
    return value ? [Buffer.from(value, 'utf8')] : [];
  }

  private releaseJsonBuffer(): void {
    this.jsonBuffer = undefined;
    this.jsonLength = 0;
  }

  private unsupported(message: string, checkName: string): LocalVaultError {
    return new LocalVaultError('invalid_upstream_response', 502, message, 'response_uninspectable', undefined, undefined, checkName);
  }
}

class CredentialTextMatcher {
  private readonly variants: readonly string[];
  private readonly lookBehind: number;
  private failureTables?: Int32Array[];
  private pending = '';

  constructor(secrets: readonly string[]) {
    this.variants = BrokerCredentialFields.responseCredentialVariants(secrets);
    this.lookBehind = Math.max(12, ...this.variants.map(value => value.length - 1));
  }

  push(value: string, rejectUnsupportedEncoding: boolean): string {
    const combined = this.pending + value;
    if (rejectUnsupportedEncoding && BrokerCredentialFields.hasUnsupportedTextEncoding(combined)) {
      this.pending = '';
      throw new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing text uses an unsupported escape representation', 'response_uninspectable', undefined, undefined, 'unsupported_text_encoding');
    }
    const match = this.firstMatch(combined);
    if (match >= 0) {
      this.pending = '';
      throw new LocalVaultError('invalid_upstream_response', 502, 'Upstream response echoed a credential', 'upstream_echoed_credential', undefined, undefined, 'credential_echo');
    }
    // Raw text keeps a fixed look-behind so escape sequences split across chunks stay visible to the
    // encoding check. Already-inspected frames only hold the suffix that could still begin a variant.
    const safeLength = rejectUnsupportedEncoding
      ? Math.max(0, combined.length - this.lookBehind)
      : this.possibleVariantStart(combined);
    const safe = combined.slice(0, safeLength);
    this.pending = combined.slice(safeLength);
    return safe;
  }

  finish(): string {
    if (this.firstMatch(this.pending) >= 0) {
      this.pending = '';
      throw new LocalVaultError('invalid_upstream_response', 502, 'Upstream response echoed a credential', 'upstream_echoed_credential', undefined, undefined, 'credential_echo');
    }
    const safe = this.pending;
    this.pending = '';
    return safe;
  }

  /**
   * Earliest offset whose remaining text is a proper prefix of some variant (value.length if none).
   * Linear per variant: a KMP automaton over the bounded tail finds the longest suffix of the text
   * that is a proper prefix of the variant, so large frames and long secrets cannot stall the loop.
   */
  private possibleVariantStart(value: string): number {
    const tail = value.slice(Math.max(0, value.length - this.lookBehind));
    let overlap = 0;
    this.failureTables ??= this.variants.map(variant => CredentialTextMatcher.failureTable(variant));
    this.variants.forEach((variant, index) => {
      overlap = Math.max(overlap, CredentialTextMatcher.suffixPrefixOverlap(variant, this.failureTables![index], tail));
    });
    return value.length - overlap;
  }

  private static failureTable(pattern: string): Int32Array {
    const table = new Int32Array(pattern.length);
    for (let index = 1, length = 0; index < pattern.length; index++) {
      while (length > 0 && pattern[index] !== pattern[length]) length = table[length - 1];
      if (pattern[index] === pattern[length]) length++;
      table[index] = length;
    }
    return table;
  }

  /** Length of the longest suffix of text that is a proper prefix of pattern. */
  private static suffixPrefixOverlap(pattern: string, table: Int32Array, text: string): number {
    let state = 0;
    for (let index = 0; index < text.length; index++) {
      const unit = text[index];
      while (state > 0 && pattern[state] !== unit) state = table[state - 1];
      if (pattern[state] === unit) state++;
      if (state === pattern.length) state = table[state - 1];
    }
    return state;
  }

  private firstMatch(value: string): number {
    let earliest = -1;
    for (const variant of this.variants) {
      const offset = value.indexOf(variant);
      if (offset >= 0 && (earliest < 0 || offset < earliest)) earliest = offset;
    }
    return earliest;
  }
}
