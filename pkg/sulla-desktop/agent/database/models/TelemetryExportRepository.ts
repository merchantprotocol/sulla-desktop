// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';
import type { TelemetryBoundaryKind } from '../../services/telemetry/TelemetryTypes';

export type TelemetryExportDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/** Raw wallet-sealed `agent_transcript_messages` row returned by `TelemetryExportRepository`. */
export interface TranscriptExportRow {
  readonly rowId: string;
  readonly threadId: string;
  readonly jobId: string | null;
  readonly taskIndex: number | null;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly eventType: string | null;
  readonly role: string | null;
  readonly at: string | null;
  readonly rawEvent: unknown;
  readonly rawEventError: string | null;
}

/** Raw wallet-sealed `conversation_messages` row returned by `TelemetryExportRepository`. */
export interface ChatExportRow {
  readonly messageId: string;
  readonly seq: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly transcriptThreadId: string;
  readonly agentId: string | null;
  readonly role: string | null;
  readonly kind: string | null;
  readonly at: string | null;
  readonly content: string | null;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly toolCalls: unknown;
  readonly callJson: unknown;
  readonly toolResult: unknown;
  readonly toolResultMasked: boolean;
  readonly model: string | null;
  readonly status: string | null;
}

/** Bounded paginated batch result returned by export repository reads. */
export interface TelemetryExportBatchResult<T> {
  readonly rows: readonly T[];
  readonly scannedRows: number;
  readonly pagesRead: number;
  readonly rowCapHit: boolean;
  readonly timedOut: boolean;
}

export interface TranscriptExportQueryParams {
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly throughTranscriptId?: string | null;
  readonly walletPattern: string;
  readonly pageSize?: number;
  readonly rowCap?: number;
  readonly timeoutMs?: number;
}

export interface ChatExportQueryParams {
  readonly threadIds: readonly string[];
  readonly boundaryKind: TelemetryBoundaryKind;
  readonly throughIso: string;
  readonly throughChatSeq?: string | null;
  readonly walletPattern: string;
  readonly pageSize?: number;
  readonly rowCap?: number;
  readonly timeoutMs?: number;
}

/** Positional SQL parameter collector for parameterized queries. */
class SqlParamList {
  readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${ this.values.length }`;
  }
}

/**
 * Bounded, keyset-paginated, read-only SQL repository for portable telemetry
 * bundle export over `agent_transcript_messages`, `conversation_messages`,
 * `conversation_history`, and `agent_transcript_cursors`.
 *
 * Enforces:
 * - Strict watermark clamping (`<= throughIso`, optional `<= throughTranscriptId`,
 *   optional `<= throughChatSeq`)
 * - Frozen-scope immutability (MF-3): preserves pre-freeze rows soft-deleted
 *   after `throughIso` (`deleted_at IS NULL OR deleted_at > $through`) across
 *   `conversation_history`, `conversation_messages`, and companion assistant rows,
 *   and masks `tool_result` ONLY on post-freeze mutations (`updated_at > $through
 *   AND (deleted_at IS NULL OR updated_at < deleted_at)`) or post-freeze
 *   `completedAt`/`finishedAt` timestamps inside `tool_result`
 * - Multi-layer full-payload SQL crypto-wallet seals (MF-6 + A6): full-text
 *   `~* $walletPattern` (zero `left(..., 4096)` truncation) plus parenthesized
 *   `walletIdSeal` and `chatWalletIdSeal` covering `transcript_thread_id`,
 *   `thread_id`, and `conversation_id`
 */
export class TelemetryExportRepository {
  static readonly DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;
  static readonly DEFAULT_THREAD_BATCH_SIZE = 25;
  static readonly DEFAULT_PAGE_SIZE = 500;
  static readonly DEFAULT_ROW_CAP = 10_000;

  private static readonly MIN_TIMEOUT_MS = 250;
  private static readonly MAX_PAGE_SIZE = 1_000;
  private static readonly DIGITS_RE = /^\d+$/;
  // Strict calendar-safe ISO-8601 regex excluding year 0000, Feb 29, and out-of-range
  // timezone offsets (> ±15:59) so Postgres ::timestamptz never throws SQLSTATE 22008/22009;
  // Node-side timestamp check covers leap days and arbitrary ISO dates.
  private static readonly PG_SAFE_ISO_TS_RE =
    '^[1-9][0-9]{3}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-](0[0-9]|1[0-5]):[0-5][0-9])$';
  private static readonly PG_EPOCH_MS_RE = '^[0-9]{12,15}$';
  private static readonly TOOL_RESULT_TIMESTAMP_KEYS: readonly string[] = Object.freeze([
    'completedAt',
    'finishedAt',
    'completed_at',
    'finished_at',
  ]);

  constructor(
    private readonly database: TelemetryExportDatabase = postgresClient,
    private readonly statementTimeoutMs: number = TelemetryExportRepository.DEFAULT_STATEMENT_TIMEOUT_MS,
    private readonly threadBatchSize: number = TelemetryExportRepository.DEFAULT_THREAD_BATCH_SIZE,
  ) {}

  /**
   * Fetches persisted `wallet_call_ids` per thread/conversation ID from
   * `agent_transcript_cursors` in bounded batches for Node-side defense-in-depth
   * wallet filtering.
   */
  async fetchWalletCallIds(
    threadIds: readonly string[],
    timeoutMs?: number,
  ): Promise<{ readonly map: Map<string, ReadonlySet<string>>; readonly timedOut: boolean }> {
    const clean = this.cleanIds(threadIds);
    const map = new Map<string, ReadonlySet<string>>();
    if (clean.length === 0) return { map, timedOut: false };

    let timedOut = false;
    for (const batch of this.chunk(clean)) {
      try {
        const rows = await this.read<{ thread_id: string; wallet_call_ids: string[] | null }>(`
          SELECT thread_id, wallet_call_ids
          FROM agent_transcript_cursors
          WHERE thread_id = ANY($1::text[])
            AND cardinality(wallet_call_ids) > 0
        `, [batch], timeoutMs);

        for (const row of rows) {
          if (Array.isArray(row.wallet_call_ids) && row.wallet_call_ids.length > 0) {
            map.set(row.thread_id, new Set(row.wallet_call_ids.filter(Boolean)));
          }
        }
      } catch (err) {
        if (this.isTimeoutError(err)) {
          timedOut = true;
          break;
        }
        throw err;
      }
    }

    return { map, timedOut };
  }

  /**
   * Keyset-paginates full `agent_transcript_messages` rows for `threadIds`
   * within `COALESCE(m.event_at, m.ingested_at) <= throughIso` (and optional
   * `m.id <= throughTranscriptId`), enforcing full-payload SQL wallet regex and
   * `agent_transcript_cursors.wallet_call_ids` seals.
   */
  async fetchTranscriptExportRows(
    params: TranscriptExportQueryParams,
  ): Promise<TelemetryExportBatchResult<TranscriptExportRow>> {
    const cleanThreads = this.cleanIds(params.threadIds);
    if (cleanThreads.length === 0) {
      return { rows: [], scannedRows: 0, pagesRead: 0, rowCapHit: false, timedOut: false };
    }

    const rowCap = this.clampPositiveInt(params.rowCap, TelemetryExportRepository.DEFAULT_ROW_CAP);
    const pageSize = Math.min(
      TelemetryExportRepository.MAX_PAGE_SIZE,
      this.clampPositiveInt(params.pageSize, TelemetryExportRepository.DEFAULT_PAGE_SIZE),
    );

    const collected: TranscriptExportRow[] = [];
    const seenRowIds = new Set<string>();
    let scannedRows = 0;
    let pagesRead = 0;
    let rowCapHit = false;
    let timedOut = false;

    for (const batch of this.chunk(cleanThreads)) {
      if (collected.length >= rowCap) {
        rowCapHit = true;
        break;
      }

      let cursorAt: string | null = null;
      let cursorId: string | null = null;

      while (collected.length < rowCap) {
        const remaining = rowCap - collected.length;
        const effectivePageLimit = Math.min(pageSize, remaining);

        const p = new SqlParamList();
        const threadsParam = p.add(batch);
        const throughParam = p.add(params.throughIso);
        const walletParam = p.add(params.walletPattern);
        const limitParam = p.add(effectivePageLimit + 1);

        const extraWhere: string[] = [];
        if (this.isDigitString(params.throughTranscriptId)) {
          extraWhere.push(`AND m.id <= ${ p.add(params.throughTranscriptId) }::bigint`);
        }
        if (cursorAt !== null && cursorId !== null && this.isDigitString(cursorId)) {
          extraWhere.push(
            `AND (COALESCE(m.event_at, m.ingested_at), m.id) > (${ p.add(cursorAt) }::timestamptz, ${ p.add(cursorId) }::bigint)`,
          );
        }

        try {
          const rows = await this.read<{
            row_id: string;
            thread_id: string;
            job_id: string | null;
            task_index: number | string | null;
            agent_id: string | null;
            provider: string | null;
            model: string | null;
            event_type: string | null;
            role: string | null;
            at: Date | string | null;
            cursor_at: string | null;
            raw_event: unknown;
            raw_event_error: string | null;
          }>(`
            SELECT
              m.id::text AS row_id,
              m.thread_id,
              m.job_id,
              m.task_index,
              m.agent_id,
              COALESCE(m.raw_event->>'provider', m.provider) AS provider,
              COALESCE(m.raw_event->>'model', m.model) AS model,
              m.event_type,
              m.role,
              COALESCE(m.event_at, m.ingested_at) AS at,
              to_char((COALESCE(m.event_at, m.ingested_at)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
              m.raw_event,
              m.raw_event_error
            FROM agent_transcript_messages m
            WHERE m.thread_id = ANY(${ threadsParam }::text[])
              AND COALESCE(m.event_at, m.ingested_at) <= ${ throughParam }::timestamptz
              ${ extraWhere.join(' ') }
              AND ${ this.transcriptWalletIdSeal('m') }
              AND NOT (
                concat_ws(
                  ' ',
                  m.thread_id,
                  m.job_id,
                  m.agent_id,
                  m.provider,
                  m.model,
                  m.event_type,
                  m.raw_event::text,
                  m.raw_event_error
                ) ~* ${ walletParam }
              )
            ORDER BY COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC
            LIMIT ${ limitParam }::int
          `, p.values, params.timeoutMs);

          pagesRead += 1;
          scannedRows += rows.length;

          const hasMoreInBatch = rows.length > effectivePageLimit;
          const kept = hasMoreInBatch ? rows.slice(0, effectivePageLimit) : rows;
          if (kept.length === 0) break;

          let addedThisPage = 0;
          for (const row of kept) {
            if (seenRowIds.has(row.row_id)) continue;
            seenRowIds.add(row.row_id);
            addedThisPage += 1;
            collected.push({
              rowId:         row.row_id,
              threadId:      row.thread_id,
              jobId:         row.job_id,
              taskIndex:     this.nullableNumber(row.task_index),
              agentId:       row.agent_id,
              provider:      row.provider,
              model:         row.model,
              eventType:     row.event_type,
              role:          row.role,
              at:            this.iso(row.at),
              rawEvent:      row.raw_event ?? null,
              rawEventError: row.raw_event_error,
            });
          }

          if (hasMoreInBatch && collected.length >= rowCap) {
            rowCapHit = true;
            break;
          }
          if (!hasMoreInBatch || addedThisPage === 0) {
            break;
          }

          const lastRow = kept[kept.length - 1];
          const nextCursorAt = lastRow.cursor_at ?? this.iso(lastRow.at);
          const nextCursorId = lastRow.row_id;
          if (!nextCursorAt || !this.isDigitString(nextCursorId)) {
            break;
          }
          if (nextCursorAt === cursorAt && nextCursorId === cursorId) {
            break;
          }
          cursorAt = nextCursorAt;
          cursorId = nextCursorId;
        } catch (err) {
          if (this.isTimeoutError(err)) {
            timedOut = true;
            break;
          }
          throw err;
        }
      }

      if (timedOut || rowCapHit) break;
    }

    collected.sort((a, b) => this.compareTranscriptRows(a, b));

    return {
      rows: collected,
      scannedRows,
      pagesRead,
      rowCapHit,
      timedOut,
    };
  }

  /**
   * Keyset-paginates full `conversation_messages` rows for `threadIds` within
   * `m.created_at <= throughIso` (and optional `m.seq <= throughChatSeq`),
   * enforcing MF-3 frozen-scope soft-delete preservation and `tool_result`
   * post-watermark masking alongside MF-6 full-payload SQL wallet seals.
   */
  async fetchChatExportRows(
    params: ChatExportQueryParams,
  ): Promise<TelemetryExportBatchResult<ChatExportRow>> {
    const cleanThreads = this.cleanIds(params.threadIds);
    if (cleanThreads.length === 0) {
      return { rows: [], scannedRows: 0, pagesRead: 0, rowCapHit: false, timedOut: false };
    }

    const isFrozen = params.boundaryKind === 'frozen_scope';
    const throughMs = Date.parse(params.throughIso);
    const rowCap = this.clampPositiveInt(params.rowCap, TelemetryExportRepository.DEFAULT_ROW_CAP);
    const pageSize = Math.min(
      TelemetryExportRepository.MAX_PAGE_SIZE,
      this.clampPositiveInt(params.pageSize, TelemetryExportRepository.DEFAULT_PAGE_SIZE),
    );

    const collected: ChatExportRow[] = [];
    const seenMessageIds = new Set<string>();
    let scannedRows = 0;
    let pagesRead = 0;
    let rowCapHit = false;
    let timedOut = false;

    for (const batch of this.chunk(cleanThreads)) {
      if (collected.length >= rowCap) {
        rowCapHit = true;
        break;
      }

      let cursorAt: string | null = null;
      let cursorSeq: string | null = null;
      let cursorMessageId: string | null = null;

      while (collected.length < rowCap) {
        const remaining = rowCap - collected.length;
        const effectivePageLimit = Math.min(pageSize, remaining);

        const p = new SqlParamList();
        const threadsParam = p.add(batch);
        const throughParam = p.add(params.throughIso);
        const walletParam = p.add(params.walletPattern);
        const limitParam = p.add(effectivePageLimit + 1);

        const chAliveClause = isFrozen
          ? `(ch.deleted_at IS NULL OR ch.deleted_at > ${ throughParam }::timestamptz)`
          : 'ch.deleted_at IS NULL';
        const mAliveClause = isFrozen
          ? `(m.deleted_at IS NULL OR m.deleted_at > ${ throughParam }::timestamptz)`
          : 'm.deleted_at IS NULL';
        const aAliveClause = isFrozen
          ? `(a.deleted_at IS NULL OR a.deleted_at > ${ throughParam }::timestamptz) AND a.created_at <= ${ throughParam }::timestamptz`
          : 'a.deleted_at IS NULL';

        const extraWhere: string[] = [];
        let assistantSeqBound = '';
        if (this.isDigitString(params.throughChatSeq)) {
          const seqBoundParam = p.add(params.throughChatSeq);
          extraWhere.push(`AND m.seq <= ${ seqBoundParam }::bigint`);
          if (isFrozen) {
            assistantSeqBound = `AND a.seq <= ${ seqBoundParam }::bigint`;
          }
        }
        if (cursorAt !== null && cursorSeq !== null && cursorMessageId !== null && this.isDigitString(cursorSeq)) {
          extraWhere.push(
            `AND (m.created_at, m.seq, m.id) > (${ p.add(cursorAt) }::timestamptz, ${ p.add(cursorSeq) }::bigint, ${ p.add(cursorMessageId) })`,
          );
        }

        // MF-3: mask tool_result, content, and status on tool rows when updated after freeze
        // (not merely soft-deleted after freeze) OR when tool_result carries a
        // completedAt/finishedAt timestamp strictly > $through.
        const toolResultMaskSql = isFrozen
          ? `(
              m.tool_name IS NOT NULL
              AND (
                (
                  m.updated_at > ${ throughParam }::timestamptz
                  AND (m.deleted_at IS NULL OR m.updated_at < m.deleted_at)
                )
                OR (
                  jsonb_typeof(m.tool_result) = 'object'
                  AND (
                    ${ this.jsonTimestampAfterSql("m.tool_result->>'completedAt'", throughParam) }
                    OR ${ this.jsonTimestampAfterSql("m.tool_result->>'finishedAt'", throughParam) }
                    OR ${ this.jsonTimestampAfterSql("m.tool_result->>'completed_at'", throughParam) }
                    OR ${ this.jsonTimestampAfterSql("m.tool_result->>'finished_at'", throughParam) }
                  )
                )
              )
            )`
          : 'FALSE';

        const chWalletCheck = `NOT (concat_ws(' ', ch.id, ch.thread_id, ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url) ~* ${ walletParam })`;

        try {
          const rows = await this.read<{
            message_id: string;
            seq: string;
            conversation_id: string;
            thread_id: string;
            transcript_thread_id: string;
            agent_id: string | null;
            role: string | null;
            kind: string | null;
            at: Date | string | null;
            cursor_at: string | null;
            content: string | null;
            tool_name: string | null;
            call_id: string | null;
            tool_calls: unknown;
            call_json: unknown;
            tool_result: unknown;
            tool_result_masked: boolean | null;
            model: string | null;
            status: string | null;
          }>(`
            WITH matched_conv AS (
              SELECT
                ch.id AS conversation_id,
                COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
                COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
                ch.agent_id
              FROM conversation_history ch
              WHERE ${ chAliveClause }
                AND ch.id = ANY(${ threadsParam }::text[])
                AND ${ chWalletCheck }
              UNION
              SELECT
                ch.id AS conversation_id,
                COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
                COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
                ch.agent_id
              FROM conversation_history ch
              WHERE ${ chAliveClause }
                AND ch.thread_id = ANY(${ threadsParam }::text[])
                AND ${ chWalletCheck }
              UNION
              SELECT
                ch.id AS conversation_id,
                COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
                COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
                ch.agent_id
              FROM conversation_history ch
              WHERE ${ chAliveClause }
                AND (ch.thread_state->'thread'->>'backendThreadId') = ANY(${ threadsParam }::text[])
                AND ${ chWalletCheck }
            )
            SELECT
              m.id AS message_id,
              m.seq::text AS seq,
              mc.conversation_id,
              mc.thread_id,
              mc.transcript_thread_id,
              mc.agent_id,
              m.role,
              m.kind,
              m.created_at AS at,
              to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at,
              CASE WHEN COALESCE(${ toolResultMaskSql }, FALSE) THEN NULL::text ELSE m.content END AS content,
              m.tool_name,
              m.tool_call_id AS call_id,
              m.tool_calls,
              call.value AS call_json,
              CASE WHEN COALESCE(${ toolResultMaskSql }, FALSE) THEN NULL::jsonb ELSE m.tool_result END AS tool_result,
              COALESCE(${ toolResultMaskSql }, FALSE) AS tool_result_masked,
              m.model,
              CASE WHEN COALESCE(${ toolResultMaskSql }, FALSE) THEN NULL::text ELSE m.status END AS status
            FROM matched_conv mc
            JOIN conversation_messages m
              ON m.conversation_id = mc.conversation_id
            LEFT JOIN LATERAL (
              SELECT a.tool_calls
              FROM conversation_messages a
              WHERE m.tool_name IS NOT NULL
                AND jsonb_typeof(m.tool_calls) IS DISTINCT FROM 'array'
                AND m.tool_call_id IS NOT NULL
                AND a.conversation_id = m.conversation_id
                AND ${ aAliveClause }
                ${ assistantSeqBound }
                AND a.seq < m.seq
                AND a.seq >= m.seq - 500
                AND jsonb_typeof(a.tool_calls) = 'array'
                AND a.tool_calls @> jsonb_build_array(jsonb_build_object('id', m.tool_call_id))
              ORDER BY a.seq DESC
              LIMIT 1
            ) assistant ON TRUE
            LEFT JOIN LATERAL (
              SELECT c.value
              FROM jsonb_array_elements(
                COALESCE(
                  CASE WHEN jsonb_typeof(m.tool_calls) = 'array' THEN m.tool_calls END,
                  assistant.tool_calls,
                  '[]'::jsonb
                )
              ) c
              WHERE m.tool_name IS NOT NULL
              ORDER BY ((c.value->>'id') = m.tool_call_id) DESC NULLS LAST
              LIMIT 1
            ) call ON TRUE
            WHERE ${ mAliveClause }
              AND m.created_at <= ${ throughParam }::timestamptz
              ${ extraWhere.join(' ') }
              AND NOT (
                concat_ws(
                  ' ',
                  m.tool_name,
                  m.content,
                  m.tool_calls::text,
                  call.value::text,
                  m.tool_result::text,
                  m.parts::text,
                  m.meta::text
                ) ~* ${ walletParam }
              )
              AND (
                m.tool_call_id IS NULL
                OR ${ this.chatWalletIdSeal('mc.transcript_thread_id', 'mc.thread_id', 'mc.conversation_id', 'm.tool_call_id') }
              )
              AND NOT (
                jsonb_typeof(m.tool_calls) = 'array'
                AND EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(m.tool_calls) AS tc(value)
                  WHERE (tc.value->>'id') IS NOT NULL
                    AND NOT (${ this.chatWalletIdSeal('mc.transcript_thread_id', 'mc.thread_id', 'mc.conversation_id', "tc.value->>'id'") })
                )
              )
            ORDER BY m.created_at ASC, m.seq ASC, m.id ASC
            LIMIT ${ limitParam }::int
          `, p.values, params.timeoutMs);

          pagesRead += 1;
          scannedRows += rows.length;

          const hasMoreInBatch = rows.length > effectivePageLimit;
          const kept = hasMoreInBatch ? rows.slice(0, effectivePageLimit) : rows;
          if (kept.length === 0) break;

          let addedThisPage = 0;
          for (const row of kept) {
            if (seenMessageIds.has(row.message_id)) continue;
            seenMessageIds.add(row.message_id);
            addedThisPage += 1;

            const sqlMasked = row.tool_result_masked === true;
            const nodeMasked = !sqlMasked
              && isFrozen
              && Number.isFinite(throughMs)
              && this.hasPostWatermarkToolResultTimestamp(row.tool_result, throughMs);
            const toolResultMasked = sqlMasked || nodeMasked;
            const maskToolRowFields = toolResultMasked && row.tool_name !== null;

            collected.push({
              messageId:          row.message_id,
              seq:                row.seq,
              conversationId:     row.conversation_id,
              threadId:           row.thread_id,
              transcriptThreadId: row.transcript_thread_id,
              agentId:            row.agent_id,
              role:               row.role,
              kind:               row.kind,
              at:                 this.iso(row.at),
              content:            maskToolRowFields ? null : row.content,
              toolName:           row.tool_name,
              callId:             row.call_id,
              toolCalls:          row.tool_calls ?? null,
              callJson:           row.call_json ?? null,
              toolResult:         toolResultMasked ? null : (row.tool_result ?? null),
              toolResultMasked,
              model:              row.model,
              status:             maskToolRowFields ? null : row.status,
            });
          }

          if (hasMoreInBatch && collected.length >= rowCap) {
            rowCapHit = true;
            break;
          }
          if (!hasMoreInBatch || addedThisPage === 0) {
            break;
          }

          const lastRow = kept[kept.length - 1];
          const nextCursorAt = lastRow.cursor_at ?? this.iso(lastRow.at);
          const nextCursorSeq = lastRow.seq;
          const nextCursorMsgId = lastRow.message_id;
          if (!nextCursorAt || !this.isDigitString(nextCursorSeq) || !nextCursorMsgId) {
            break;
          }
          if (
            nextCursorAt === cursorAt
            && nextCursorSeq === cursorSeq
            && nextCursorMsgId === cursorMessageId
          ) {
            break;
          }
          cursorAt = nextCursorAt;
          cursorSeq = nextCursorSeq;
          cursorMessageId = nextCursorMsgId;
        } catch (err) {
          if (this.isTimeoutError(err)) {
            timedOut = true;
            break;
          }
          throw err;
        }
      }

      if (timedOut || rowCapHit) break;
    }

    collected.sort((a, b) => this.compareChatRows(a, b));

    return {
      rows: collected,
      scannedRows,
      pagesRead,
      rowCapHit,
      timedOut,
    };
  }

  /**
   * SQL wallet-call-id seal for `agent_transcript_messages` rows covering
   * top-level tool calls, Codex `item` calls, and Claude `cli_event` content
   * array `tool_use` / `tool_result` blocks across both `m.thread_id` and any
   * `conversation_history` thread alias (`id`, `thread_id`, `backendThreadId`).
   * All expressions around `||` vs `->>` are strictly parenthesized.
   */
  private transcriptWalletIdSeal(alias: string): string {
    const directCallId = `COALESCE((${ alias }.raw_event->>'toolCallId'), (${ alias }.raw_event->>'tool_call_id'), (${ alias }.raw_event->>'call_id'), (${ alias }.raw_event->'event'->'item'->>'id'), (${ alias }.raw_event->'event'->'item'->>'call_id'))`;
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_cursors wc
      CROSS JOIN LATERAL unnest(wc.wallet_call_ids) AS w(id)
      WHERE wc.thread_id IN (
          SELECT (${ alias }.thread_id)
          UNION
          SELECT v.alias_id
          FROM conversation_history ch
          CROSS JOIN LATERAL (VALUES (ch.id), (NULLIF(btrim(ch.thread_id), '')), (NULLIF(btrim((ch.thread_state->'thread'->>'backendThreadId')), ''))) AS v(alias_id)
          WHERE ch.id = (${ alias }.thread_id)
            AND v.alias_id IS NOT NULL
          UNION
          SELECT v.alias_id
          FROM conversation_history ch
          CROSS JOIN LATERAL (VALUES (ch.id), (NULLIF(btrim(ch.thread_id), '')), (NULLIF(btrim((ch.thread_state->'thread'->>'backendThreadId')), ''))) AS v(alias_id)
          WHERE ch.thread_id = (${ alias }.thread_id)
            AND v.alias_id IS NOT NULL
          UNION
          SELECT v.alias_id
          FROM conversation_history ch
          CROSS JOIN LATERAL (VALUES (ch.id), (NULLIF(btrim(ch.thread_id), '')), (NULLIF(btrim((ch.thread_state->'thread'->>'backendThreadId')), ''))) AS v(alias_id)
          WHERE (ch.thread_state->'thread'->>'backendThreadId') = (${ alias }.thread_id)
            AND v.alias_id IS NOT NULL
        )
        AND (
          ${ this.callIdMatchesSql(directCallId, 'w.id') }
          OR (
            ${ alias }.event_type = 'cli_event'
            AND jsonb_typeof(${ alias }.raw_event->'event'->'message'->'content') = 'array'
            AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(${ alias }.raw_event->'event'->'message'->'content') AS blk(value)
              WHERE ${ this.callIdMatchesSql("COALESCE((blk.value->>'tool_use_id'), (blk.value->>'id'))", 'w.id') }
            )
          )
        )
    )`;
  }

  /**
   * SQL wallet-call-id seal for `conversation_messages` rows (`^tool_` prefix
   * stripped, checked across `transcript_thread_id`, `thread_id`, AND
   * `conversation_id`, with all expressions parenthesized around `||` vs `->>`).
   */
  private chatWalletIdSeal(
    transcriptThreadExpr: string,
    threadExpr: string,
    conversationIdExpr: string,
    callIdExpr: string,
  ): string {
    const normalized = `(regexp_replace((${ callIdExpr }), '^tool_', ''))`;
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_cursors wc
      CROSS JOIN LATERAL unnest(wc.wallet_call_ids) AS w(id)
      WHERE wc.thread_id IN ((${ transcriptThreadExpr }), (${ threadExpr }), (${ conversationIdExpr }))
        AND (${ callIdExpr }) IS NOT NULL
        AND ${ this.callIdMatchesSql(normalized, 'w.id') }
    )`;
  }

  /**
   * Parenthesized exact or scoped `-<id>` suffix match between a candidate call
   * ID expression and a persisted sealed wallet call ID (`w.id`).
   */
  private callIdMatchesSql(callIdExpr: string, sealedIdExpr: string): string {
    const cid = `(${ callIdExpr })`;
    const sid = `(${ sealedIdExpr })`;
    const sanitizedSid = `(regexp_replace(${ sid }, '[^A-Za-z0-9_.-]', '-', 'g'))`;
    return `(
      ${ cid } IS NOT NULL
      AND (
        ${ cid } = ${ sid }
        OR right(${ cid }, length(${ sid }) + 1) = ('-' || ${ sanitizedSid })
        OR right(${ sid }, length(${ cid }) + 1) = ('-' || ${ cid })
      )
    )`;
  }

  /**
   * Calendar-safe SQL predicate testing whether a JSONB text field holds an
   * ISO-8601 timestamp or Unix epoch-ms value strictly greater than `throughParam`.
   */
  private jsonTimestampAfterSql(jsonTextExpr: string, throughParam: string): string {
    const expr = `NULLIF(btrim(${ jsonTextExpr }), '')`;
    return `(
      CASE
        WHEN ${ expr } ~ '${ TelemetryExportRepository.PG_SAFE_ISO_TS_RE }' THEN (${ expr })::timestamptz > ${ throughParam }::timestamptz
        WHEN ${ expr } ~ '${ TelemetryExportRepository.PG_EPOCH_MS_RE }' THEN to_timestamp(((${ expr })::double precision) / 1000.0) > ${ throughParam }::timestamptz
        ELSE FALSE
      END
    )`;
  }

  /**
   * Node-side companion check for MF-3 `tool_result` completion timestamps
   * (covers leap days like Feb 29, numeric ms epochs, and ISO strings).
   */
  private hasPostWatermarkToolResultTimestamp(toolResult: unknown, throughMs: number): boolean {
    if (!toolResult || typeof toolResult !== 'object' || Array.isArray(toolResult)) {
      return false;
    }
    const record = toolResult as Record<string, unknown>;
    for (const key of TelemetryExportRepository.TOOL_RESULT_TIMESTAMP_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed) && parsed > throughMs) {
          return true;
        }
      } else if (typeof value === 'number' && Number.isFinite(value)) {
        const ms = value >= 1e11 ? value : value * 1000;
        if (ms > throughMs) {
          return true;
        }
      }
    }
    return false;
  }

  private compareTranscriptRows(a: TranscriptExportRow, b: TranscriptExportRow): number {
    const aMs = a.at ? Date.parse(a.at) : Number.NEGATIVE_INFINITY;
    const bMs = b.at ? Date.parse(b.at) : Number.NEGATIVE_INFINITY;
    if (aMs !== bMs) return aMs < bMs ? -1 : 1;
    if (this.isDigitString(a.rowId) && this.isDigitString(b.rowId)) {
      const aBig = BigInt(a.rowId);
      const bBig = BigInt(b.rowId);
      if (aBig !== bBig) return aBig < bBig ? -1 : 1;
    }
    return a.rowId < b.rowId ? -1 : a.rowId > b.rowId ? 1 : 0;
  }

  private compareChatRows(a: ChatExportRow, b: ChatExportRow): number {
    const aMs = a.at ? Date.parse(a.at) : Number.NEGATIVE_INFINITY;
    const bMs = b.at ? Date.parse(b.at) : Number.NEGATIVE_INFINITY;
    if (aMs !== bMs) return aMs < bMs ? -1 : 1;
    if (this.isDigitString(a.seq) && this.isDigitString(b.seq)) {
      const aBig = BigInt(a.seq);
      const bBig = BigInt(b.seq);
      if (aBig !== bBig) return aBig < bBig ? -1 : 1;
    }
    return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
  }

  private read<T>(sqlText: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
    const bounded = Math.max(
      TelemetryExportRepository.MIN_TIMEOUT_MS,
      Math.min(timeoutMs ?? this.statementTimeoutMs, this.statementTimeoutMs),
    );
    return this.database.withStatementTimeout(bounded, () => this.database.query<T>(sqlText, params));
  }

  private chunk<T>(items: readonly T[]): T[][] {
    const size = Math.max(1, Math.floor(this.threadBatchSize));
    const batches: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
      batches.push(items.slice(i, i + size));
    }
    return batches;
  }

  private cleanIds(ids: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }

  private isDigitString(value: string | null | undefined): value is string {
    return typeof value === 'string' && value.length > 0 && TelemetryExportRepository.DIGITS_RE.test(value);
  }

  private isTimeoutError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const record = err as { code?: unknown; message?: unknown };
    if (record.code === '57014') return true;
    return typeof record.message === 'string' && /statement timeout|canceling statement due to statement timeout/i.test(record.message);
  }

  private iso(value: Date | string | null): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(value);
  }

  private nullableNumber(value: number | string | null): number | null {
    if (value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  private clampPositiveInt(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.floor(value));
  }
}
