// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  TelemetryActionIdParts,
  TelemetryActionSource,
  TelemetryCursorSortKey,
  TelemetryResult,
  TelemetrySourceRank,
  TelemetryTimelineCursor,
  TelemetryTimelineSource,
} from './TelemetryTypes';

/**
 * Encodes, decodes, validates, and compares versioned timeline cursors
 * (`v1:<base64url>` over the 5-part total-order tuple
 * `(eventAtMs, sourceRank, primarySeq, tieId, subIndex)`) and deterministic
 * action IDs (`v1:<source>:<rowId>:<subIndex>:<canonicalThreadId>`).
 */
export class TelemetryCursorCodec {
  private static readonly CURSOR_VERSION = 1 as const;
  private static readonly CURSOR_PREFIX = 'v1:';
  private static readonly ACTION_PREFIX = 'v1:';
  private static readonly BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
  private static readonly PRIMARY_SEQ_RE = /^\d+$/;
  private static readonly NON_NEG_INT_RE = /^(?:0|[1-9][0-9]*)$/;
  private static readonly CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
  private static readonly CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/;
  private static readonly MAX_CURSOR_BYTES = 1536;
  private static readonly MAX_PRIMARY_SEQ_DIGITS = 64;
  private static readonly MAX_TIE_ID_LENGTH = 512;
  private static readonly MAX_ACTION_ID_LENGTH = 512;

  private static readonly VALID_ACTION_SOURCES: ReadonlySet<string> = new Set<TelemetryActionSource>([
    'transcript',
    'chat',
    'job',
  ]);

  /** Maps a timeline source name to its deterministic cursor sort rank. */
  sourceRankFor(source: TelemetryTimelineSource): TelemetrySourceRank {
    switch (source) {
    case 'job_lifecycle': return 0;
    case 'transcript': return 1;
    case 'chat': return 2;
    }
  }

  /** Maps a deterministic cursor sort rank back to its timeline source name. */
  sourceForRank(rank: TelemetrySourceRank): TelemetryTimelineSource {
    switch (rank) {
    case 0: return 'job_lifecycle';
    case 1: return 'transcript';
    case 2: return 'chat';
    }
  }

  /** Builds a canonical 5-part cursor for a `job_lifecycle` event (`sourceRank = 0`). */
  buildJobLifecycleCursor(
    eventAtMs: number,
    jobId: string,
    taskIndex: number,
    phase: string,
    subIndex = 0,
  ): TelemetryTimelineCursor {
    return {
      v:          1,
      eventAtMs,
      sourceRank: 0,
      primarySeq: '0',
      tieId:      `${ jobId }:${ taskIndex }:${ phase }`,
      subIndex,
    };
  }

  /** Builds a canonical 5-part cursor for a `transcript` event (`sourceRank = 1`). */
  buildTranscriptCursor(
    eventAtMs: number,
    transcriptRowId: string | bigint,
    canonicalThreadId: string,
    subIndex = 0,
  ): TelemetryTimelineCursor {
    return {
      v:          1,
      eventAtMs,
      sourceRank: 1,
      primarySeq: String(transcriptRowId),
      tieId:      canonicalThreadId,
      subIndex,
    };
  }

  /** Builds a canonical 5-part cursor for a `chat` event (`sourceRank = 2`). */
  buildChatCursor(
    eventAtMs: number,
    chatSeq: string | bigint | number,
    conversationId: string,
    messageId: string,
    subIndex = 0,
  ): TelemetryTimelineCursor {
    return {
      v:          1,
      eventAtMs,
      sourceRank: 2,
      primarySeq: String(chatSeq),
      tieId:      `${ conversationId }:${ messageId }`,
      subIndex,
    };
  }

  /**
   * Encodes a validated 5-part timeline cursor into an opaque `v1:<base64url>` token.
   * Throws a `RangeError` if the caller supplies malformed internal fields.
   */
  encodeCursor(cursor: TelemetryTimelineCursor): string {
    const validated = this.validateCursorObject(cursor, 'cursor');
    if (!validated.ok) {
      throw new RangeError(validated.error.message);
    }
    const payload = JSON.stringify({
      v:          TelemetryCursorCodec.CURSOR_VERSION,
      eventAtMs:  validated.value.eventAtMs,
      sourceRank: validated.value.sourceRank,
      primarySeq: validated.value.primarySeq,
      tieId:      validated.value.tieId,
      subIndex:   validated.value.subIndex,
    });
    return `${ TelemetryCursorCodec.CURSOR_PREFIX }${ Buffer.from(payload, 'utf8').toString('base64url') }`;
  }

  /**
   * Strictly decodes and validates an opaque `v1:<base64url>` timeline cursor.
   * Never throws; rejects unknown versions, negative values, malformed base64url,
   * invalid JSON, non-digit `primarySeq`, or empty/oversized `tieId`.
   */
  decodeCursor(raw: unknown, field = 'after'): TelemetryResult<TelemetryTimelineCursor> {
    if (typeof raw !== 'string') {
      return this.cursorError('Cursor must be a non-empty string.', field);
    }
    if (raw.length === 0 || raw.trim() !== raw) {
      return this.cursorError('Cursor must be a non-empty string without leading or trailing whitespace.', field);
    }
    if (Buffer.byteLength(raw, 'utf8') > TelemetryCursorCodec.MAX_CURSOR_BYTES) {
      return this.cursorError('Cursor exceeds maximum allowed size.', field);
    }

    const colonIndex = raw.indexOf(':');
    if (colonIndex <= 0) {
      return this.cursorError('Cursor must start with a version prefix ("v1:").', field);
    }

    const prefix = raw.slice(0, colonIndex + 1);
    if (prefix !== TelemetryCursorCodec.CURSOR_PREFIX) {
      return this.cursorError(`Unsupported cursor version "${ raw.slice(0, colonIndex) }". Expected "v1".`, field);
    }

    const encoded = raw.slice(colonIndex + 1);
    if (encoded.length === 0 || !TelemetryCursorCodec.BASE64URL_RE.test(encoded)) {
      return this.cursorError('Cursor payload is not valid base64url.', field);
    }
    if (encoded.length % 4 === 1) {
      return this.cursorError('Cursor payload has invalid base64url length.', field);
    }

    let decodedBytes: Buffer;
    try {
      decodedBytes = Buffer.from(encoded, 'base64url');
    } catch {
      return this.cursorError('Cursor payload could not be base64url decoded.', field);
    }
    if (decodedBytes.toString('base64url') !== encoded) {
      return this.cursorError('Cursor payload is not canonical base64url.', field);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(decodedBytes.toString('utf8'));
    } catch {
      return this.cursorError('Cursor payload is not valid JSON.', field);
    }

    return this.validateCursorObject(parsed, field);
  }

  /**
   * Encodes deterministic action coordinates into
   * `v1:<source>:<rowId>:<subIndex>:<canonicalThreadId>`.
   */
  encodeActionId(parts: Omit<TelemetryActionIdParts, 'v'> & { readonly v?: 1 }): string {
    const validated = this.validateActionIdParts(parts, 'actionId');
    if (!validated.ok) {
      throw new RangeError(validated.error.message);
    }
    const { source, rowId, subIndex, canonicalThreadId } = validated.value;
    return `${ TelemetryCursorCodec.ACTION_PREFIX }${ source }:${ rowId }:${ subIndex }:${ canonicalThreadId }`;
  }

  /**
   * Strictly decodes and validates a deterministic `actionId` string:
   * `v1:<source>:<rowId>:<subIndex>:<canonicalThreadId>`.
   * Never throws; returns a structured `INVALID_ACTION_ID` error on failure.
   */
  decodeActionId(raw: unknown, field = 'actionId'): TelemetryResult<TelemetryActionIdParts> {
    if (typeof raw !== 'string') {
      return this.actionIdError('actionId must be a non-empty string.', field);
    }
    if (raw.length === 0 || raw.trim() !== raw) {
      return this.actionIdError('actionId must be a non-empty string without leading or trailing whitespace.', field);
    }
    if (raw.length > TelemetryCursorCodec.MAX_ACTION_ID_LENGTH) {
      return this.actionIdError('actionId exceeds maximum allowed length.', field);
    }
    if (TelemetryCursorCodec.CONTROL_OR_SPACE_RE.test(raw)) {
      return this.actionIdError('actionId must not contain whitespace or control characters.', field);
    }

    const c1 = raw.indexOf(':');
    if (c1 <= 0) return this.actionIdError('actionId must start with "v1:".', field);
    const version = raw.slice(0, c1);
    if (version !== 'v1') {
      return this.actionIdError(`Unsupported actionId version "${ version }". Expected "v1".`, field);
    }

    const c2 = raw.indexOf(':', c1 + 1);
    if (c2 < 0) return this.actionIdError('actionId is missing required segments.', field);
    const source = raw.slice(c1 + 1, c2);

    const c3 = raw.indexOf(':', c2 + 1);
    if (c3 < 0) return this.actionIdError('actionId is missing rowId, subIndex, or canonicalThreadId.', field);
    const rowId = raw.slice(c2 + 1, c3);

    const c4 = raw.indexOf(':', c3 + 1);
    if (c4 < 0) return this.actionIdError('actionId is missing subIndex or canonicalThreadId.', field);
    const subIndexRaw = raw.slice(c3 + 1, c4);
    const canonicalThreadId = raw.slice(c4 + 1);

    if (!TelemetryCursorCodec.NON_NEG_INT_RE.test(subIndexRaw)) {
      return this.actionIdError('actionId subIndex must be a non-negative integer.', field);
    }
    const subIndex = Number(subIndexRaw);

    return this.validateActionIdParts({
      v: 1,
      source: source as TelemetryActionSource,
      rowId,
      subIndex,
      canonicalThreadId,
    }, field);
  }

  /**
   * BigInt-safe 5-part total ordering comparator for
   * `(eventAtMs, sourceRank, primarySeq, tieId, subIndex)`.
   * Returns `-1` when `a < b`, `0` when equal, and `1` when `a > b`.
   */
  compareCursorKeys(a: TelemetryCursorSortKey, b: TelemetryCursorSortKey): -1 | 0 | 1 {
    if (a.eventAtMs !== b.eventAtMs) {
      return a.eventAtMs < b.eventAtMs ? -1 : 1;
    }
    if (a.sourceRank !== b.sourceRank) {
      return a.sourceRank < b.sourceRank ? -1 : 1;
    }
    const aSeq = BigInt(a.primarySeq);
    const bSeq = BigInt(b.primarySeq);
    if (aSeq !== bSeq) {
      return aSeq < bSeq ? -1 : 1;
    }
    if (a.tieId !== b.tieId) {
      return a.tieId < b.tieId ? -1 : 1;
    }
    if (a.subIndex !== b.subIndex) {
      return a.subIndex < b.subIndex ? -1 : 1;
    }
    return 0;
  }

  /** Returns true when `key` comes strictly after `cursor` in the given sort direction. */
  isAfterCursor(
    key: TelemetryCursorSortKey,
    cursor: TelemetryTimelineCursor,
    direction: 'asc' | 'desc' = 'asc',
  ): boolean {
    const cmp = this.compareCursorKeys(key, cursor);
    return direction === 'asc' ? cmp > 0 : cmp < 0;
  }

  private validateCursorObject(raw: unknown, field: string): TelemetryResult<TelemetryTimelineCursor> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return this.cursorError('Cursor payload must be a JSON object.', field);
    }

    const record = raw as Record<string, unknown>;
    const allowedKeys = ['v', 'eventAtMs', 'sourceRank', 'primarySeq', 'tieId', 'subIndex'];
    for (const key of Object.keys(record)) {
      if (!allowedKeys.includes(key)) {
        return this.cursorError(`Cursor contains unexpected field "${ key }".`, field);
      }
    }

    if (record.v !== TelemetryCursorCodec.CURSOR_VERSION) {
      return this.cursorError('Cursor version must be 1.', field);
    }

    const eventAtMs = record.eventAtMs;
    if (typeof eventAtMs !== 'number' || !Number.isSafeInteger(eventAtMs) || eventAtMs < 0) {
      return this.cursorError('Cursor eventAtMs must be a non-negative safe integer.', field);
    }

    const sourceRank = record.sourceRank;
    if (sourceRank !== 0 && sourceRank !== 1 && sourceRank !== 2) {
      return this.cursorError('Cursor sourceRank must be 0 (job_lifecycle), 1 (transcript), or 2 (chat).', field);
    }

    const primarySeq = record.primarySeq;
    if (
      typeof primarySeq !== 'string'
      || primarySeq.length === 0
      || primarySeq.length > TelemetryCursorCodec.MAX_PRIMARY_SEQ_DIGITS
      || !TelemetryCursorCodec.PRIMARY_SEQ_RE.test(primarySeq)
    ) {
      return this.cursorError('Cursor primarySeq must be a non-negative base-10 digit string.', field);
    }

    const tieId = record.tieId;
    if (
      typeof tieId !== 'string'
      || tieId.length === 0
      || tieId.trim().length === 0
      || tieId.trim() !== tieId
      || tieId.length > TelemetryCursorCodec.MAX_TIE_ID_LENGTH
      || TelemetryCursorCodec.CONTROL_CHAR_RE.test(tieId)
    ) {
      return this.cursorError(
        `Cursor tieId must be a non-empty bounded string (max ${ TelemetryCursorCodec.MAX_TIE_ID_LENGTH } chars).`,
        field,
      );
    }

    const subIndex = record.subIndex;
    if (typeof subIndex !== 'number' || !Number.isSafeInteger(subIndex) || subIndex < 0) {
      return this.cursorError('Cursor subIndex must be a non-negative safe integer.', field);
    }

    return {
      ok:    true,
      value: {
        v:          1,
        eventAtMs,
        sourceRank,
        primarySeq,
        tieId,
        subIndex,
      },
    };
  }

  private validateActionIdParts(
    parts: {
      readonly v?: unknown;
      readonly source?: unknown;
      readonly rowId?: unknown;
      readonly subIndex?: unknown;
      readonly canonicalThreadId?: unknown;
    },
    field: string,
  ): TelemetryResult<TelemetryActionIdParts> {
    if (parts.v !== undefined && parts.v !== 1) {
      return this.actionIdError('actionId version must be 1.', field);
    }
    if (typeof parts.source !== 'string' || !TelemetryCursorCodec.VALID_ACTION_SOURCES.has(parts.source)) {
      return this.actionIdError('actionId source must be one of "transcript", "chat", or "job".', field);
    }
    if (
      typeof parts.rowId !== 'string'
      || parts.rowId.length === 0
      || parts.rowId.includes(':')
      || TelemetryCursorCodec.CONTROL_OR_SPACE_RE.test(parts.rowId)
    ) {
      return this.actionIdError('actionId rowId must be a non-empty token without ":" or whitespace.', field);
    }
    if (typeof parts.subIndex !== 'number' || !Number.isSafeInteger(parts.subIndex) || parts.subIndex < 0) {
      return this.actionIdError('actionId subIndex must be a non-negative safe integer.', field);
    }
    if (
      typeof parts.canonicalThreadId !== 'string'
      || parts.canonicalThreadId.length === 0
      || TelemetryCursorCodec.CONTROL_OR_SPACE_RE.test(parts.canonicalThreadId)
    ) {
      return this.actionIdError('actionId canonicalThreadId must be a non-empty token without whitespace.', field);
    }

    return {
      ok:    true,
      value: {
        v:                 1,
        source:            parts.source as TelemetryActionSource,
        rowId:             parts.rowId,
        subIndex:          parts.subIndex,
        canonicalThreadId: parts.canonicalThreadId,
      },
    };
  }

  private cursorError(message: string, field: string): TelemetryResult<never> {
    return { ok: false, error: { code: 'INVALID_CURSOR', message, field } };
  }

  private actionIdError(message: string, field: string): TelemetryResult<never> {
    return { ok: false, error: { code: 'INVALID_ACTION_ID', message, field } };
  }
}
