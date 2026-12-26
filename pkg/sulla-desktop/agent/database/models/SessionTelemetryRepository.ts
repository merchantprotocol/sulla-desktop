// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';

export type SessionTelemetryDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/** Bounded batch result returned by list/summary repository scans. */
export interface TelemetryQueryBatchResult<T> {
  readonly rows: readonly T[];
  readonly scannedRows: number;
  readonly rowCapHit: boolean;
  readonly timedOut: boolean;
}

/** Non-`cli_event` transcript row (`tool_call`, `graph_*`, `message`) projected without full `raw_event`. */
export interface TranscriptTelemetryRow {
  readonly rowId: string;
  readonly threadId: string;
  readonly jobId: string | null;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly eventType: string;
  readonly role: string | null;
  readonly at: string | null;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly argsPreview: string | null;
  readonly hasResult: boolean;
  readonly resultPreview: string | null;
  readonly outcome: unknown;
  readonly durationMs: number | null;
  readonly storage: { readonly truncated?: boolean; readonly original_byte_size?: number } | null;
  readonly errorText: string | null;
  readonly statusText: string | null;
}

/** `cli_event` tool use, tool result, or Codex item row read via `idx_agent_transcript_cli_tools`. */
export interface CliToolTelemetryRow {
  readonly shape: 'claude_tool_use' | 'claude_tool_result' | 'codex_item';
  readonly cliPhase: string;
  readonly rowId: string;
  readonly subIndex: number;
  readonly threadId: string;
  readonly jobId: string | null;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly at: string | null;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly argsPreview: string | null;
  readonly hasResult: boolean;
  readonly resultPreview: string | null;
  readonly isError: boolean;
  readonly outcome: unknown;
  readonly errorText: string | null;
}

/** `conversation_messages` tool or message row projected with SQL wallet seal. */
export interface ChatTelemetryRow {
  readonly messageId: string;
  readonly seq: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly transcriptThreadId: string;
  readonly agentId: string | null;
  readonly role: string | null;
  readonly kind: string | null;
  readonly at: string | null;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly argsPreview: string | null;
  readonly hasResult: boolean;
  readonly resultPreview: string | null;
  readonly outcome: unknown;
  readonly errorText: string | null;
}

/** `agent_jobs` + `agent_job_tasks` row for deterministic lifecycle events (never references `agent_job_tasks.error`). */
export interface JobLifecycleTelemetryRow {
  readonly jobId: string;
  readonly taskIndex: number | null;
  readonly threadId: string | null;
  readonly parentThreadId: string | null;
  readonly parentJobId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
  readonly taskStatus: string | null;
  readonly jobStatus: string | null;
  readonly completionStatus: string | null;
  readonly summary: string | null;
  readonly stopReason: string | null;
  readonly waitReason: string | null;
  readonly jobError: string | null;
  readonly jobStopReason: string | null;
  readonly createdAt: string | null;
  readonly startedAtMs: number | null;
  readonly finishedAt: string | null;
  readonly finishedAtMs: number | null;
  readonly returnedAtMs: number | null;
}

/** Full single transcript row fetched by PK for `SessionActionDetailService`. */
export interface SingleTranscriptRow {
  readonly rowId: string;
  readonly threadId: string;
  readonly jobId: string | null;
  readonly agentId: string | null;
  readonly provider: string | null;
  readonly eventType: string | null;
  readonly role: string | null;
  readonly at: string | null;
  readonly rawEvent: unknown;
}

/** Paired Claude `tool_result` block fetched via `idx_agent_transcript_cli_tools`. */
export interface SingleClaudeCompanionResult {
  readonly rowId: string;
  readonly threadId: string;
  readonly callId: string;
  readonly at: string | null;
  readonly content: string | null;
  readonly isError: boolean;
}

/** Paired Codex `item.completed` row fetched via `idx_agent_transcript_cli_tools`. */
export interface SingleCodexCompanionResult {
  readonly rowId: string;
  readonly threadId: string;
  readonly callId: string;
  readonly at: string | null;
  readonly item: Record<string, unknown>;
}

/** Full single chat row fetched by PK for `SessionActionDetailService`. */
export interface SingleChatRow {
  readonly messageId: string;
  readonly seq: string;
  readonly conversationId: string;
  readonly threadId: string;
  readonly transcriptThreadId: string;
  readonly agentId: string | null;
  readonly role: string | null;
  readonly kind: string | null;
  readonly at: string | null;
  readonly toolName: string | null;
  readonly callId: string | null;
  readonly content: string | null;
  readonly callJson: unknown;
  readonly toolResult: unknown;
}

/** Thread-level wallet-origin verification context for single-action detail lookups. */
export interface ThreadWalletContextResult {
  readonly walletOriginDetected: boolean;
  readonly aliases: readonly string[];
  readonly walletCallIds: readonly string[];
}

export interface TranscriptEventQueryParams {
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly throughTranscriptId?: string | null;
  readonly afterFloorIso?: string | null;
  readonly afterMinId?: string | null;
  readonly rowCap: number;
  readonly minPerBatch?: number;
  readonly previewLimitChars: number;
  readonly walletPattern: string;
  readonly timeoutMs?: number;
}

export interface TranscriptMessageThreadsQueryParams {
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly throughTranscriptId?: string | null;
  readonly walletPattern: string;
  readonly timeoutMs?: number;
}

export interface ChatEventQueryParams {
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly throughChatSeq?: string | null;
  readonly isFrozenScope?: boolean;
  readonly afterFloorIso?: string | null;
  readonly rowCap: number;
  readonly minPerBatch?: number;
  readonly previewLimitChars: number;
  readonly walletPattern: string;
  readonly timeoutMs?: number;
}

export interface JobLifecycleQueryParams {
  readonly jobIds: readonly string[];
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly walletPattern: string;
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
 * Index-aligned, bounded SQL repository for session summary, paginated
 * timeline, and single-action drill-down reads over `agent_transcript_messages`,
 * `conversation_messages`, `agent_jobs`, `agent_job_tasks`, and
 * `agent_transcript_cursors`.
 *
 * Enforces MF-1 (exact partial index predicates from migration 0203, no
 * unfiltered `cli_event` scans, no whole `raw_event` projections in list
 * queries, no `OR` + `ORDER BY` on `agent_transcript_messages`, 25-thread
 * batching, `withStatementTimeout(5000)`) and MF-3 (SQL crypto-wallet seals
 * without ever referencing nonexistent `agent_job_tasks.error`). Transcript
 * reads are normally consistent within the 250 ms batch window (longer during
 * outages or spool replay).
 */
export class SessionTelemetryRepository {
  private static readonly DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;
  private static readonly MIN_TIMEOUT_MS = 250;
  private static readonly DEFAULT_THREAD_BATCH_SIZE = 25;
  private static readonly DIGITS_RE = /^\d+$/;

  constructor(
    private readonly database: SessionTelemetryDatabase = postgresClient,
    private readonly statementTimeoutMs: number = SessionTelemetryRepository.DEFAULT_STATEMENT_TIMEOUT_MS,
    private readonly threadBatchSize: number = SessionTelemetryRepository.DEFAULT_THREAD_BATCH_SIZE,
  ) {}

  /**
   * Fetches persisted `wallet_call_ids` per thread from `agent_transcript_cursors`
   * in bounded batches for Node-side defense-in-depth wallet filtering.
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
   * Lightweight index-aligned lookup returning the subset of `threadIds` that
   * have at least one transcript `event_type = 'message'` row at or before
   * `throughIso` (and optional `throughTranscriptId`), respecting the wallet
   * seal and bounded by `withStatementTimeout`.
   */
  async fetchThreadsWithTranscriptMessages(
    params: TranscriptMessageThreadsQueryParams,
  ): Promise<{ readonly threadIds: ReadonlySet<string>; readonly timedOut: boolean }> {
    const clean = this.cleanIds(params.threadIds);
    const threadIds = new Set<string>();
    if (clean.length === 0) return { threadIds, timedOut: false };

    let timedOut = false;
    for (const batch of this.chunk(clean)) {
      const p = new SqlParamList();
      const threadsParam = p.add(batch);
      const throughParam = p.add(params.throughIso);
      const walletParam = p.add(params.walletPattern);
      const throughIdClause = this.isDigitString(params.throughTranscriptId)
        ? `AND m.id <= ${ p.add(params.throughTranscriptId) }::bigint`
        : '';

      try {
        const rows = await this.read<{ thread_id: string }>(`
          SELECT t.thread_id
          FROM unnest(${ threadsParam }::text[]) AS t(thread_id)
          WHERE NOT (t.thread_id ~* ${ walletParam })
            AND EXISTS (
              SELECT 1
              FROM agent_transcript_messages m
              WHERE m.thread_id = t.thread_id
                AND m.event_type = 'message'
                AND COALESCE(m.event_at, m.ingested_at) <= ${ throughParam }::timestamptz
                ${ throughIdClause }
            )
        `, p.values, params.timeoutMs);

        for (const row of rows) {
          if (row.thread_id) threadIds.add(row.thread_id);
        }
      } catch (err) {
        if (this.isTimeoutError(err)) {
          timedOut = true;
          break;
        }
        throw err;
      }
    }

    return { threadIds, timedOut };
  }

  /**
   * Reads non-`cli_event` transcript rows (`tool_call`, `graph_started`,
   * `graph_completed`, `graph_aborted`, `message`) on the
   * `(thread_id, event_type, COALESCE(event_at, ingested_at), id)` index.
   * Never projects `raw_event` whole; applies SQL wallet-call-id and pattern seals.
   */
  async fetchNonCliTranscriptEvents(
    params: TranscriptEventQueryParams,
  ): Promise<TelemetryQueryBatchResult<TranscriptTelemetryRow>> {
    const cleanThreads = this.cleanIds(params.threadIds);
    if (cleanThreads.length === 0) {
      return { rows: [], scannedRows: 0, rowCapHit: false, timedOut: false };
    }

    const rowCap = Math.max(1, Math.floor(params.rowCap));
    const previewCap = Math.max(0, Math.floor(params.previewLimitChars));
    const batches = this.chunk(cleanThreads);
    const perBatchLimit = this.computePerBatchLimit(rowCap, batches.length, params.minPerBatch);
    const collected: TranscriptTelemetryRow[] = [];
    let scannedRows = 0;
    let rowCapHit = false;
    let timedOut = false;

    for (const batch of batches) {
      const p = new SqlParamList();
      const threadsParam = p.add(batch);
      const throughParam = p.add(params.throughIso);
      const walletParam = p.add(params.walletPattern);
      const previewParam = p.add(previewCap);
      const limitParam = p.add(perBatchLimit + 1);

      const extraWhere: string[] = [];
      if (this.isDigitString(params.throughTranscriptId)) {
        extraWhere.push(`AND m.id <= ${ p.add(params.throughTranscriptId) }::bigint`);
      }
      if (params.afterFloorIso) {
        if (this.isDigitString(params.afterMinId)) {
          extraWhere.push(
            `AND (COALESCE(m.event_at, m.ingested_at), m.id) >= (${ p.add(params.afterFloorIso) }::timestamptz, ${ p.add(params.afterMinId) }::bigint)`,
          );
        } else {
          extraWhere.push(`AND COALESCE(m.event_at, m.ingested_at) >= ${ p.add(params.afterFloorIso) }::timestamptz`);
        }
      }

      try {
        const rows = await this.read<{
          row_id: string;
          thread_id: string;
          job_id: string | null;
          agent_id: string | null;
          provider: string | null;
          event_type: string;
          role: string | null;
          at: Date | string | null;
          tool_name: string | null;
          call_id: string | null;
          args_preview: string | null;
          has_result: boolean | null;
          result_preview: string | null;
          outcome: unknown;
          duration_ms: number | string | null;
          storage: unknown;
          error_text: string | null;
          status_text: string | null;
        }>(`
          SELECT
            m.id::text AS row_id,
            m.thread_id,
            m.job_id,
            m.agent_id,
            m.provider,
            m.event_type,
            m.role,
            COALESCE(m.event_at, m.ingested_at) AS at,
            CASE WHEN m.event_type = 'tool_call' THEN m.raw_event->>'toolName' END AS tool_name,
            CASE WHEN m.event_type = 'tool_call' THEN m.raw_event->>'toolCallId' END AS call_id,
            CASE WHEN m.event_type = 'tool_call' AND ${ previewParam }::int > 0
              THEN left(COALESCE((m.raw_event->'args')::text, ''), ${ previewParam }::int)
            END AS args_preview,
            CASE WHEN m.event_type = 'tool_call'
              THEN (m.raw_event->'result') IS NOT NULL
              ELSE FALSE
            END AS has_result,
            CASE WHEN m.event_type = 'tool_call' AND ${ previewParam }::int > 0
              THEN left(${ this.textOf("m.raw_event->'result'") }, ${ previewParam }::int)
            END AS result_preview,
            CASE WHEN m.event_type = 'tool_call' AND jsonb_typeof(m.raw_event->'result') = 'object'
              THEN jsonb_strip_nulls(jsonb_build_object(
                'success', m.raw_event->'result'->'success',
                'successBoolean', m.raw_event->'result'->'successBoolean',
                'isError', m.raw_event->'result'->'isError',
                'is_error', m.raw_event->'result'->'is_error',
                'error', CASE WHEN m.raw_event->'result'->'error' IS NOT NULL
                  THEN to_jsonb(left(${ this.textOf("m.raw_event->'result'->'error'") }, 240)) END,
                'status', m.raw_event->'result'->'status',
                'exit_code', m.raw_event->'result'->'exit_code'
              ))
            END AS outcome,
            CASE WHEN m.event_type = 'tool_call' AND (m.raw_event->>'durationMs') ~ '^[0-9]+(\\.[0-9]+)?$'
              THEN (m.raw_event->>'durationMs')::double precision
            END AS duration_ms,
            CASE WHEN m.event_type = 'tool_call' THEN m.raw_event->'_transcript_storage' END AS storage,
            CASE
              WHEN m.event_type = 'tool_call' AND m.raw_event->'result'->'error' IS NOT NULL
                THEN left(${ this.textOf("m.raw_event->'result'->'error'") }, 240)
              WHEN m.raw_event->'error' IS NOT NULL
                THEN left(${ this.textOf("m.raw_event->'error'") }, 240)
            END AS error_text,
            CASE WHEN m.event_type IN ('graph_started', 'graph_completed', 'graph_aborted')
              THEN left(COALESCE(m.raw_event->>'reason', m.raw_event->>'status', ''), 240)
            END AS status_text
          FROM agent_transcript_messages m
          WHERE m.thread_id = ANY(${ threadsParam }::text[])
            AND m.event_type IN ('tool_call', 'graph_started', 'graph_completed', 'graph_aborted', 'message')
            AND COALESCE(m.event_at, m.ingested_at) <= ${ throughParam }::timestamptz
            ${ extraWhere.join(' ') }
            AND (
              m.event_type <> 'tool_call'
              OR ${ this.walletIdSeal('m.thread_id', "m.raw_event->>'toolCallId'") }
            )
            AND NOT (
              concat_ws(
                ' ',
                CASE WHEN m.event_type = 'tool_call' THEN m.raw_event->>'toolName' END,
                CASE WHEN m.event_type = 'tool_call' THEN left(COALESCE((m.raw_event->'args')::text, ''), 4096) END,
                CASE WHEN m.event_type = 'tool_call' THEN left(COALESCE(${ this.textOf("m.raw_event->'result'") }, ''), 4096) END,
                CASE WHEN m.event_type <> 'message' THEN left(COALESCE(m.raw_event->>'error', m.raw_event->>'reason', ''), 512) END
              ) ~* ${ walletParam }
            )
          ORDER BY COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC
          LIMIT ${ limitParam }::int
        `, p.values, params.timeoutMs);

        scannedRows += rows.length;
        const hitInBatch = rows.length > perBatchLimit;
        const kept = hitInBatch ? rows.slice(0, perBatchLimit) : rows;
        for (const row of kept) {
          collected.push({
            rowId:         row.row_id,
            threadId:      row.thread_id,
            jobId:         row.job_id,
            agentId:       row.agent_id,
            provider:      row.provider,
            eventType:     row.event_type,
            role:          row.role,
            at:            this.iso(row.at),
            toolName:      row.tool_name,
            callId:        row.call_id,
            argsPreview:   row.args_preview,
            hasResult:     row.has_result === true,
            resultPreview: row.result_preview,
            outcome:       row.outcome ?? null,
            durationMs:    this.nullableNumber(row.duration_ms),
            storage:       this.parseStorageStub(row.storage),
            errorText:     row.error_text,
            statusText:    row.status_text,
          });
        }
        if (hitInBatch) {
          rowCapHit = true;
        }
      } catch (err) {
        if (this.isTimeoutError(err)) {
          timedOut = true;
          break;
        }
        throw err;
      }
    }

    return { rows: collected, scannedRows, rowCapHit, timedOut };
  }

  /**
   * Reads Claude `assistant`/`user` tool blocks and Codex `item.started`/`item.completed`
   * tool rows using the EXACT partial index predicate of `idx_agent_transcript_cli_tools`
   * from migration `0203_agent_transcript_telemetry_indexes.ts`.
   * Never scans unfiltered `cli_event` prompt rows and never projects `raw_event` whole.
   */
  async fetchCliToolEvents(
    params: TranscriptEventQueryParams,
  ): Promise<TelemetryQueryBatchResult<CliToolTelemetryRow>> {
    const cleanThreads = this.cleanIds(params.threadIds);
    if (cleanThreads.length === 0) {
      return { rows: [], scannedRows: 0, rowCapHit: false, timedOut: false };
    }

    const rowCap = Math.max(1, Math.floor(params.rowCap));
    const previewCap = Math.max(0, Math.floor(params.previewLimitChars));
    const batches = this.chunk(cleanThreads);
    const perBatchLimit = this.computePerBatchLimit(rowCap, batches.length, params.minPerBatch);
    const collected: CliToolTelemetryRow[] = [];
    let scannedRows = 0;
    let rowCapHit = false;
    let timedOut = false;

    for (const batch of batches) {
      const p = new SqlParamList();
      const threadsParam = p.add(batch);
      const throughParam = p.add(params.throughIso);
      const walletParam = p.add(params.walletPattern);
      const previewParam = p.add(previewCap);
      const keepParam = p.add(perBatchLimit);
      const limitParam = p.add(perBatchLimit + 1);

      const extraWhere: string[] = [];
      if (this.isDigitString(params.throughTranscriptId)) {
        extraWhere.push(`AND m.id <= ${ p.add(params.throughTranscriptId) }::bigint`);
      }
      if (params.afterFloorIso) {
        if (this.isDigitString(params.afterMinId)) {
          extraWhere.push(
            `AND (COALESCE(m.event_at, m.ingested_at), m.id) >= (${ p.add(params.afterFloorIso) }::timestamptz, ${ p.add(params.afterMinId) }::bigint)`,
          );
        } else {
          extraWhere.push(`AND COALESCE(m.event_at, m.ingested_at) >= ${ p.add(params.afterFloorIso) }::timestamptz`);
        }
      }

      try {
        const rows = await this.read<{
          scan_count: number | string;
          shape: 'claude_tool_use' | 'claude_tool_result' | 'codex_item' | null;
          cli_phase: string | null;
          row_id: string | null;
          sub_index: number | string | null;
          thread_id: string | null;
          job_id: string | null;
          agent_id: string | null;
          provider: string | null;
          at: Date | string | null;
          tool_name: string | null;
          call_id: string | null;
          args_preview: string | null;
          has_result: boolean | null;
          result_preview: string | null;
          is_error: boolean | null;
          outcome: unknown;
          error_text: string | null;
        }>(`
          WITH cli_scan AS (
            SELECT
              m.id,
              m.thread_id,
              m.job_id,
              m.agent_id,
              COALESCE(m.raw_event->>'provider', m.provider) AS provider,
              COALESCE(m.event_at, m.ingested_at) AS at,
              m.raw_event->'event' AS ev,
              row_number() OVER (ORDER BY COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC) AS scan_rn
            FROM agent_transcript_messages m
            WHERE m.thread_id = ANY(${ threadsParam }::text[])
              AND m.event_type = 'cli_event'
              AND ((m.raw_event -> 'event') ->> 'type') IN ('assistant', 'user', 'item.started', 'item.completed')
              AND COALESCE(m.event_at, m.ingested_at) <= ${ throughParam }::timestamptz
              ${ extraWhere.join(' ') }
            ORDER BY COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC
            LIMIT ${ limitParam }::int
          ),
          cli_kept AS (
            SELECT id, thread_id, job_id, agent_id, provider, at, ev
            FROM cli_scan
            WHERE scan_rn <= ${ keepParam }::int
          ),
          expanded AS (
            SELECT
              'claude_tool_use'::text AS shape,
              'assistant'::text AS cli_phase,
              r.id AS id_num,
              r.id::text AS row_id,
              (block.ordinality - 1)::int AS sub_index,
              r.thread_id,
              r.job_id,
              r.agent_id,
              r.provider,
              r.at,
              block.value->>'name' AS tool_name,
              block.value->>'id' AS call_id,
              CASE WHEN ${ previewParam }::int > 0
                THEN left(COALESCE((block.value->'input')::text, ''), ${ previewParam }::int)
              END AS args_preview,
              FALSE AS has_result,
              NULL::text AS result_preview,
              FALSE AS is_error,
              NULL::jsonb AS outcome,
              NULL::text AS error_text,
              concat_ws(' ', block.value->>'name', left(COALESCE((block.value->'input')::text, ''), 4096)) AS wallet_check_text
            FROM cli_kept r
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(r.ev->'message'->'content') = 'array'
                THEN r.ev->'message'->'content'
                ELSE '[]'::jsonb
              END
            ) WITH ORDINALITY AS block(value, ordinality)
            WHERE r.ev->>'type' = 'assistant'
              AND block.value->>'type' = 'tool_use'

            UNION ALL

            SELECT
              'claude_tool_result'::text AS shape,
              'user'::text AS cli_phase,
              r.id AS id_num,
              r.id::text AS row_id,
              (block.ordinality - 1)::int AS sub_index,
              r.thread_id,
              r.job_id,
              r.agent_id,
              r.provider,
              r.at,
              NULL::text AS tool_name,
              block.value->>'tool_use_id' AS call_id,
              NULL::text AS args_preview,
              TRUE AS has_result,
              CASE WHEN ${ previewParam }::int > 0
                THEN left(${ this.textOf("block.value->'content'") }, ${ previewParam }::int)
              END AS result_preview,
              (block.value->>'is_error') = 'true' AS is_error,
              jsonb_build_object('is_error', (block.value->>'is_error') = 'true') AS outcome,
              CASE WHEN (block.value->>'is_error') = 'true'
                THEN left(${ this.textOf("block.value->'content'") }, 240)
              END AS error_text,
              left(COALESCE(${ this.textOf("block.value->'content'") }, ''), 4096) AS wallet_check_text
            FROM cli_kept r
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(r.ev->'message'->'content') = 'array'
                THEN r.ev->'message'->'content'
                ELSE '[]'::jsonb
              END
            ) WITH ORDINALITY AS block(value, ordinality)
            WHERE r.ev->>'type' = 'user'
              AND block.value->>'type' = 'tool_result'

            UNION ALL

            SELECT
              'codex_item'::text AS shape,
              r.ev->>'type' AS cli_phase,
              r.id AS id_num,
              r.id::text AS row_id,
              0::int AS sub_index,
              r.thread_id,
              r.job_id,
              r.agent_id,
              r.provider,
              r.at,
              CASE r.ev->'item'->>'type'
                WHEN 'mcp_tool_call' THEN concat_ws('/', NULLIF(r.ev->'item'->>'server', ''), COALESCE(NULLIF(r.ev->'item'->>'tool', ''), 'mcp_tool_call'))
                WHEN 'function_call' THEN COALESCE(NULLIF(r.ev->'item'->>'name', ''), 'function_call')
                ELSE r.ev->'item'->>'type'
              END AS tool_name,
              COALESCE(r.ev->'item'->>'id', r.ev->'item'->>'call_id') AS call_id,
              CASE WHEN ${ previewParam }::int > 0 THEN
                left(COALESCE((
                  CASE r.ev->'item'->>'type'
                    WHEN 'command_execution' THEN jsonb_strip_nulls(jsonb_build_object('command', r.ev->'item'->'command', 'cwd', r.ev->'item'->'cwd'))
                    WHEN 'web_search' THEN jsonb_build_object('query', r.ev->'item'->'query')
                    WHEN 'file_change' THEN jsonb_build_object('changes', r.ev->'item'->'changes')
                    ELSE COALESCE(r.ev->'item'->'arguments', r.ev->'item'->'input')
                  END
                )::text, ''), ${ previewParam }::int)
              END AS args_preview,
              (r.ev->>'type' = 'item.completed') AS has_result,
              CASE WHEN r.ev->>'type' = 'item.completed' AND ${ previewParam }::int > 0
                THEN left(${ this.textOf("COALESCE(r.ev->'item'->'result', r.ev->'item'->'aggregated_output', r.ev->'item'->'output', r.ev->'item'->'error')") }, ${ previewParam }::int)
              END AS result_preview,
              FALSE AS is_error,
              jsonb_strip_nulls(jsonb_build_object(
                'status', r.ev->'item'->'status',
                'exit_code', r.ev->'item'->'exit_code',
                'error', CASE WHEN r.ev->'item'->'error' IS NOT NULL
                  THEN to_jsonb(left(${ this.textOf("r.ev->'item'->'error'") }, 240)) END
              )) AS outcome,
              CASE WHEN r.ev->'item'->'error' IS NOT NULL
                THEN left(${ this.textOf("r.ev->'item'->'error'") }, 240)
              END AS error_text,
              left(COALESCE((r.ev->'item')::text, ''), 4096) AS wallet_check_text
            FROM cli_kept r
            WHERE r.ev->>'type' IN ('item.started', 'item.completed')
              AND r.ev->'item'->>'type' IN ('command_execution', 'mcp_tool_call', 'function_call', 'web_search', 'file_change')
          )
          SELECT
            s.scan_count,
            e.shape,
            e.cli_phase,
            e.row_id,
            e.sub_index,
            e.thread_id,
            e.job_id,
            e.agent_id,
            e.provider,
            e.at,
            e.tool_name,
            e.call_id,
            e.args_preview,
            e.has_result,
            e.result_preview,
            e.is_error,
            e.outcome,
            e.error_text
          FROM (SELECT count(*)::int AS scan_count FROM cli_scan) s
          LEFT JOIN expanded e
            ON ${ this.walletIdSeal('e.thread_id', 'e.call_id') }
           AND NOT (concat_ws(' ', e.tool_name, e.error_text, e.wallet_check_text) ~* ${ walletParam })
          ORDER BY e.at ASC NULLS LAST, e.id_num ASC NULLS LAST, e.sub_index ASC NULLS LAST
        `, p.values, params.timeoutMs);

        const batchScanned = Number(rows[0]?.scan_count ?? 0);
        const hitInBatch = batchScanned > perBatchLimit;
        scannedRows += Math.min(batchScanned, perBatchLimit);

        for (const row of rows) {
          if (!row.shape || !row.row_id || !row.thread_id) continue;
          collected.push({
            shape:         row.shape,
            cliPhase:      row.cli_phase ?? '',
            rowId:         row.row_id,
            subIndex:      Number(row.sub_index ?? 0),
            threadId:      row.thread_id,
            jobId:         row.job_id,
            agentId:       row.agent_id,
            provider:      row.provider,
            at:            this.iso(row.at),
            toolName:      row.tool_name,
            callId:        row.call_id,
            argsPreview:   row.args_preview,
            hasResult:     row.has_result === true,
            resultPreview: row.result_preview,
            isError:       row.is_error === true,
            outcome:       row.outcome ?? null,
            errorText:     row.error_text,
          });
        }

        if (hitInBatch) {
          rowCapHit = true;
        }
      } catch (err) {
        if (this.isTimeoutError(err)) {
          timedOut = true;
          break;
        }
        throw err;
      }
    }

    return { rows: collected, scannedRows, rowCapHit, timedOut };
  }

  /**
   * Reads `conversation_messages` rows (both tool calls and metadata-only
   * messages) for the boundary's threads, clamped to `<= throughIso`, with
   * SQL wallet regex and `wallet_call_ids` seals.
   */
  async fetchChatEvents(
    params: ChatEventQueryParams,
  ): Promise<TelemetryQueryBatchResult<ChatTelemetryRow>> {
    const cleanThreads = this.cleanIds(params.threadIds);
    if (cleanThreads.length === 0) {
      return { rows: [], scannedRows: 0, rowCapHit: false, timedOut: false };
    }

    const rowCap = Math.max(1, Math.floor(params.rowCap));
    const previewCap = Math.max(0, Math.floor(params.previewLimitChars));
    const batches = this.chunk(cleanThreads);
    const perBatchLimit = this.computePerBatchLimit(rowCap, batches.length, params.minPerBatch);
    const collected: ChatTelemetryRow[] = [];
    const seenMessageIds = new Set<string>();
    let scannedRows = 0;
    let rowCapHit = false;
    let timedOut = false;

    for (const batch of batches) {
      const p = new SqlParamList();
      const threadsParam = p.add(batch);
      const throughParam = p.add(params.throughIso);
      const walletParam = p.add(params.walletPattern);
      const previewParam = p.add(previewCap);
      const limitParam = p.add(perBatchLimit + 1);
      const freezeMode = params.isFrozenScope === true || this.isDigitString(params.throughChatSeq);
      const chAlive = freezeMode
        ? `(ch.deleted_at IS NULL OR ch.deleted_at > ${ throughParam }::timestamptz)`
        : 'ch.deleted_at IS NULL';
      const aAlive = freezeMode
        ? `(a.deleted_at IS NULL OR a.deleted_at > ${ throughParam }::timestamptz)`
        : 'a.deleted_at IS NULL';
      const mAlive = freezeMode
        ? `(m.deleted_at IS NULL OR m.deleted_at > ${ throughParam }::timestamptz)`
        : 'm.deleted_at IS NULL';
      const seqClause = this.isDigitString(params.throughChatSeq)
        ? `AND m.seq <= ${ p.add(params.throughChatSeq) }::bigint`
        : '';
      const afterClause = params.afterFloorIso
        ? `AND m.created_at >= ${ p.add(params.afterFloorIso) }::timestamptz`
        : '';
      const postWatermarkToolMutation = freezeMode
        ? this.chatPostWatermarkToolMutationExpr('m', throughParam)
        : 'FALSE';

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
          tool_name: string | null;
          call_id: string | null;
          args_preview: string | null;
          has_result: boolean | null;
          result_preview: string | null;
          outcome: unknown;
          error_text: string | null;
        }>(`
          WITH matched_conv AS (
            SELECT
              ch.id AS conversation_id,
              COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
              COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
              ch.agent_id
            FROM conversation_history ch
            WHERE ${ chAlive } AND ch.id = ANY(${ threadsParam }::text[])
              AND NOT (concat_ws(' ', ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url) ~* ${ walletParam })
            UNION
            SELECT
              ch.id AS conversation_id,
              COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
              COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
              ch.agent_id
            FROM conversation_history ch
            WHERE ${ chAlive } AND ch.thread_id = ANY(${ threadsParam }::text[])
              AND NOT (concat_ws(' ', ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url) ~* ${ walletParam })
            UNION
            SELECT
              ch.id AS conversation_id,
              COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
              COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
              ch.agent_id
            FROM conversation_history ch
            WHERE ${ chAlive } AND ch.thread_state->'thread'->>'backendThreadId' = ANY(${ threadsParam }::text[])
              AND NOT (concat_ws(' ', ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url) ~* ${ walletParam })
          ),
          chat_rows AS (
            SELECT
              m.id AS message_id,
              m.seq::text AS seq,
              m.seq AS seq_num,
              mc.conversation_id,
              mc.thread_id,
              mc.transcript_thread_id,
              mc.agent_id,
              m.role,
              m.kind,
              m.created_at AS at,
              m.tool_name,
              m.tool_call_id AS call_id,
              CASE
                WHEN m.tool_name IS NOT NULL AND ${ postWatermarkToolMutation } THEN NULL::jsonb
                ELSE m.tool_result
              END AS tool_result,
              CASE
                WHEN m.tool_name IS NOT NULL AND ${ postWatermarkToolMutation } THEN NULL::text
                ELSE m.content
              END AS content,
              m.tool_calls,
              call.value AS call_json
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
                AND ${ aAlive }
                AND a.created_at <= ${ throughParam }::timestamptz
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
              ORDER BY (c.value->>'id' = m.tool_call_id) DESC NULLS LAST
              LIMIT 1
            ) call ON TRUE
            WHERE ${ mAlive }
              AND m.created_at <= ${ throughParam }::timestamptz
              ${ seqClause }
              ${ afterClause }
              AND NOT (concat_ws(' ', m.tool_name, m.content, m.tool_calls::text, call.value::text, m.tool_result::text) ~* ${ walletParam })
              AND (
                m.tool_call_id IS NULL
                OR ${ this.chatWalletIdSeal('mc.transcript_thread_id', 'mc.thread_id', 'mc.conversation_id', 'm.tool_call_id') }
              )
            ORDER BY m.created_at ASC, m.seq ASC, m.id ASC
            LIMIT ${ limitParam }::int
          )
          SELECT
            r.message_id,
            r.seq,
            r.conversation_id,
            r.thread_id,
            r.transcript_thread_id,
            r.agent_id,
            r.role,
            r.kind,
            r.at,
            r.tool_name,
            r.call_id,
            CASE WHEN r.tool_name IS NOT NULL AND ${ previewParam }::int > 0
              THEN left(
                COALESCE(
                  (COALESCE(r.call_json->'arguments', r.call_json->'function'->'arguments', r.call_json->'input', r.call_json->'args'))::text,
                  ''
                ),
                ${ previewParam }::int
              )
            END AS args_preview,
            CASE
              WHEN r.tool_name IS NULL THEN FALSE
              WHEN jsonb_typeof(r.tool_result) = 'object'
                THEN COALESCE(r.tool_result->>'status', '') <> 'running'
                     AND (
                       COALESCE(jsonb_typeof(r.tool_result->'output'), 'null') <> 'null'
                       OR NULLIF(r.tool_result->>'error', '') IS NOT NULL
                     )
              ELSE r.content IS NOT NULL
            END AS has_result,
            CASE WHEN r.tool_name IS NOT NULL AND ${ previewParam }::int > 0
              THEN left(
                COALESCE(${ this.textOf("r.tool_result->'output'") }, ${ this.textOf("r.tool_result->'error'") }, r.content),
                ${ previewParam }::int
              )
            END AS result_preview,
            CASE WHEN r.tool_name IS NOT NULL AND jsonb_typeof(r.tool_result) = 'object'
              THEN jsonb_strip_nulls(jsonb_build_object(
                'success', r.tool_result->'success',
                'successBoolean', r.tool_result->'successBoolean',
                'isError', r.tool_result->'isError',
                'is_error', r.tool_result->'is_error',
                'error', CASE WHEN r.tool_result->'error' IS NOT NULL
                  THEN to_jsonb(left(${ this.textOf("r.tool_result->'error'") }, 240)) END,
                'status', r.tool_result->'status',
                'exit_code', r.tool_result->'exit_code'
              ))
            END AS outcome,
            CASE WHEN r.tool_name IS NOT NULL AND r.tool_result->'error' IS NOT NULL
              THEN left(${ this.textOf("r.tool_result->'error'") }, 240)
            END AS error_text
          FROM chat_rows r
          ORDER BY r.at ASC, r.seq_num ASC, r.message_id ASC
        `, p.values, params.timeoutMs);

        scannedRows += rows.length;
        const hitInBatch = rows.length > perBatchLimit;
        const kept = hitInBatch ? rows.slice(0, perBatchLimit) : rows;
        for (const row of kept) {
          if (seenMessageIds.has(row.message_id)) continue;
          seenMessageIds.add(row.message_id);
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
            toolName:           row.tool_name,
            callId:             row.call_id,
            argsPreview:        row.args_preview,
            hasResult:          row.has_result === true,
            resultPreview:      row.result_preview,
            outcome:            row.outcome ?? null,
            errorText:          row.error_text,
          });
        }
        if (hitInBatch) {
          rowCapHit = true;
        }
      } catch (err) {
        if (this.isTimeoutError(err)) {
          timedOut = true;
          break;
        }
        throw err;
      }
    }

    return { rows: collected, scannedRows, rowCapHit, timedOut };
  }

  /**
   * Fetches `agent_jobs` and `agent_job_tasks` lifecycle rows clamped to
   * `j.created_at <= throughIso`. Enforces the SQL wallet seal across
   * `t.label, t.summary, t.stop_reason, t.wait_reason, j.error, j.stop_reason, j.results::text`
   * and NEVER references `agent_job_tasks.error`.
   */
  async fetchJobLifecycleEvents(
    params: JobLifecycleQueryParams,
  ): Promise<TelemetryQueryBatchResult<JobLifecycleTelemetryRow>> {
    const cleanJobs = this.cleanIds(params.jobIds);
    const cleanThreads = this.cleanIds(params.threadIds);
    if (cleanJobs.length === 0 && cleanThreads.length === 0) {
      return { rows: [], scannedRows: 0, rowCapHit: false, timedOut: false };
    }

    const collected: JobLifecycleTelemetryRow[] = [];
    const seenKeys = new Set<string>();
    let scannedRows = 0;
    let timedOut = false;

    const jobBatches = cleanJobs.length > 0 ? this.chunk(cleanJobs) : [[]];
    const threadBatches = cleanThreads.length > 0 ? this.chunk(cleanThreads) : [[]];
    const batchCount = Math.max(jobBatches.length, threadBatches.length);

    for (let i = 0; i < batchCount; i++) {
      const batchJobs = jobBatches[i] ?? [];
      const batchThreads = threadBatches[i] ?? [];
      if (batchJobs.length === 0 && batchThreads.length === 0) continue;

      try {
        const matchedJobsCte = batchThreads.length === 0
          ? `
          WITH matched_jobs AS (
            SELECT j.job_id
            FROM agent_jobs j
            WHERE j.job_id = ANY($1::text[])
              AND j.created_at <= $2::timestamptz
          )`
          : `
          WITH matched_jobs AS (
            SELECT j.job_id
            FROM agent_jobs j
            WHERE j.job_id = ANY($1::text[])
              AND j.created_at <= $3::timestamptz
            UNION
            SELECT t.job_id
            FROM agent_job_tasks t
            JOIN agent_jobs j ON j.job_id = t.job_id
            WHERE t.thread_id = ANY($2::text[])
              AND j.created_at <= $3::timestamptz
          )`;
        const walletParamIndex = batchThreads.length === 0 ? '$3' : '$4';
        const queryParams = batchThreads.length === 0
          ? [batchJobs, params.throughIso, params.walletPattern]
          : [batchJobs, batchThreads, params.throughIso, params.walletPattern];

        const rows = await this.read<{
          job_id: string;
          task_index: number | string | null;
          thread_id: string | null;
          parent_thread_id: string | null;
          parent_job_id: string | null;
          agent_id: string | null;
          label: string | null;
          task_status: string | null;
          job_status: string | null;
          completion_status: string | null;
          summary: string | null;
          stop_reason: string | null;
          wait_reason: string | null;
          job_error: string | null;
          job_stop_reason: string | null;
          created_at: Date | string | null;
          started_at_ms: number | string | null;
          finished_at: Date | string | null;
          finished_at_ms: number | string | null;
          returned_at_ms: number | string | null;
        }>(`
          ${ matchedJobsCte }
          SELECT
            j.job_id,
            t.task_index,
            NULLIF(btrim(t.thread_id), '') AS thread_id,
            j.parent_thread_id,
            j.parent_job_id,
            COALESCE(t.agent_id, j.parent_agent_id) AS agent_id,
            t.label,
            t.task_status,
            j.status AS job_status,
            t.completion_status,
            t.summary,
            t.stop_reason,
            t.wait_reason,
            j.error AS job_error,
            j.stop_reason AS job_stop_reason,
            j.created_at,
            t.started_at_ms,
            j.finished_at,
            t.finished_at_ms,
            t.returned_at_ms
          FROM matched_jobs mj
          JOIN agent_jobs j ON j.job_id = mj.job_id
          LEFT JOIN agent_job_tasks t ON t.job_id = j.job_id
          WHERE NOT (
            concat_ws(' ', t.label, t.summary, t.stop_reason, t.wait_reason, j.error, j.stop_reason, j.results::text) ~* ${ walletParamIndex }
          )
          ORDER BY j.created_at ASC, j.job_id ASC, t.task_index ASC NULLS FIRST
        `, queryParams, params.timeoutMs);

        scannedRows += rows.length;
        for (const row of rows) {
          const key = `${ row.job_id }:${ row.task_index ?? 'none' }`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          collected.push({
            jobId:            row.job_id,
            taskIndex:        row.task_index === null || row.task_index === undefined ? null : Number(row.task_index),
            threadId:         row.thread_id,
            parentThreadId:   row.parent_thread_id,
            parentJobId:      row.parent_job_id,
            agentId:          row.agent_id,
            label:            row.label,
            taskStatus:       row.task_status,
            jobStatus:        row.job_status,
            completionStatus: row.completion_status,
            summary:          row.summary,
            stopReason:       row.stop_reason,
            waitReason:       row.wait_reason,
            jobError:         row.job_error,
            jobStopReason:    row.job_stop_reason,
            createdAt:        this.iso(row.created_at),
            startedAtMs:      this.nullableNumber(row.started_at_ms),
            finishedAt:       this.iso(row.finished_at),
            finishedAtMs:     this.nullableNumber(row.finished_at_ms),
            returnedAtMs:     this.nullableNumber(row.returned_at_ms),
          });
        }
      } catch (err) {
        if (this.isTimeoutError(err)) {
          timedOut = true;
          break;
        }
        throw err;
      }
    }

    return { rows: collected, scannedRows, rowCapHit: false, timedOut };
  }

  /**
   * Direct primary-key lookup of a single `agent_transcript_messages` row for
   * `SessionActionDetailService`, clamped to `throughIso` and optional
   * `throughTranscriptId`.
   */
  async fetchTranscriptRowById(
    rowId: string,
    throughIso: string | null,
    throughTranscriptId: string | null,
    timeoutMs?: number,
  ): Promise<SingleTranscriptRow | null> {
    if (!this.isDigitString(rowId)) return null;
    if (this.isDigitString(throughTranscriptId) && BigInt(rowId) > BigInt(throughTranscriptId)) {
      return null;
    }

    const p = new SqlParamList();
    const idParam = p.add(rowId);
    const clauses: string[] = [`m.id = ${ idParam }::bigint`];
    if (throughIso) {
      clauses.push(`COALESCE(m.event_at, m.ingested_at) <= ${ p.add(throughIso) }::timestamptz`);
    }
    if (this.isDigitString(throughTranscriptId)) {
      clauses.push(`m.id <= ${ p.add(throughTranscriptId) }::bigint`);
    }

    const rows = await this.read<{
      row_id: string;
      thread_id: string;
      job_id: string | null;
      agent_id: string | null;
      provider: string | null;
      event_type: string | null;
      role: string | null;
      at: Date | string | null;
      raw_event: unknown;
    }>(`
      SELECT
        m.id::text AS row_id,
        m.thread_id,
        m.job_id,
        m.agent_id,
        COALESCE(m.raw_event->>'provider', m.provider) AS provider,
        m.event_type,
        m.role,
        COALESCE(m.event_at, m.ingested_at) AS at,
        m.raw_event
      FROM agent_transcript_messages m
      WHERE ${ clauses.join(' AND ') }
      LIMIT 1
    `, p.values, timeoutMs);

    const row = rows[0];
    if (!row) return null;
    return {
      rowId:     row.row_id,
      threadId:  row.thread_id,
      jobId:     row.job_id,
      agentId:   row.agent_id,
      provider:  row.provider,
      eventType: row.event_type,
      role:      row.role,
      at:        this.iso(row.at),
      rawEvent:  row.raw_event,
    };
  }

  /**
   * Targeted lookup of the companion Claude `tool_result` block for a single
   * `tool_use` call using the EXACT partial index predicate `idx_agent_transcript_cli_tools`,
   * clamped to `<= throughIso` (and optional `throughTranscriptId`).
   */
  async fetchClaudeCompanionResult(
    threadId: string,
    callId: string,
    callAtIso: string | null,
    throughIso: string | null,
    throughTranscriptId: string | null,
    timeoutMs?: number,
  ): Promise<SingleClaudeCompanionResult | null> {
    if (!threadId || !callId) return null;

    const p = new SqlParamList();
    const threadParam = p.add(threadId);
    const callIdParam = p.add(callId);
    const extra: string[] = [];
    if (callAtIso) {
      extra.push(`AND COALESCE(m.event_at, m.ingested_at) >= ${ p.add(callAtIso) }::timestamptz`);
    }
    if (throughIso) {
      extra.push(`AND COALESCE(m.event_at, m.ingested_at) <= ${ p.add(throughIso) }::timestamptz`);
    }
    if (this.isDigitString(throughTranscriptId)) {
      extra.push(`AND m.id <= ${ p.add(throughTranscriptId) }::bigint`);
    }

    const rows = await this.read<{
      row_id: string;
      thread_id: string;
      call_id: string;
      at: Date | string | null;
      content: string | null;
      is_error: boolean | null;
    }>(`
      SELECT
        m.id::text AS row_id,
        m.thread_id,
        block.value->>'tool_use_id' AS call_id,
        COALESCE(m.event_at, m.ingested_at) AS at,
        ${ this.textOf("block.value->'content'") } AS content,
        (block.value->>'is_error') = 'true' AS is_error
      FROM agent_transcript_messages m
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(m.raw_event->'event'->'message'->'content') = 'array'
          THEN m.raw_event->'event'->'message'->'content'
          ELSE '[]'::jsonb
        END
      ) AS block(value)
      WHERE m.thread_id = ${ threadParam }
        AND m.event_type = 'cli_event'
        AND ((m.raw_event -> 'event') ->> 'type') IN ('assistant', 'user', 'item.started', 'item.completed')
        AND ((m.raw_event -> 'event') ->> 'type') = 'user'
        ${ extra.join(' ') }
        AND block.value->>'type' = 'tool_result'
        AND block.value->>'tool_use_id' = ${ callIdParam }
      ORDER BY ((block.value->>'is_error') = 'true') DESC, COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC
      LIMIT 1
    `, p.values, timeoutMs);

    const row = rows[0];
    if (!row) return null;
    return {
      rowId:    row.row_id,
      threadId: row.thread_id,
      callId:   row.call_id,
      at:       this.iso(row.at),
      content:  row.content,
      isError:  row.is_error === true,
    };
  }

  /**
   * Targeted lookup of a companion Codex `item.completed` row for an `item.started`
   * action using `idx_agent_transcript_cli_tools`, clamped to `<= throughIso`.
   */
  async fetchCodexCompanionCompletion(
    threadId: string,
    callId: string,
    callAtIso: string | null,
    throughIso: string | null,
    throughTranscriptId: string | null,
    timeoutMs?: number,
  ): Promise<SingleCodexCompanionResult | null> {
    if (!threadId || !callId) return null;

    const p = new SqlParamList();
    const threadParam = p.add(threadId);
    const callIdParam = p.add(callId);
    const extra: string[] = [];
    if (callAtIso) {
      extra.push(`AND COALESCE(m.event_at, m.ingested_at) >= ${ p.add(callAtIso) }::timestamptz`);
    }
    if (throughIso) {
      extra.push(`AND COALESCE(m.event_at, m.ingested_at) <= ${ p.add(throughIso) }::timestamptz`);
    }
    if (this.isDigitString(throughTranscriptId)) {
      extra.push(`AND m.id <= ${ p.add(throughTranscriptId) }::bigint`);
    }

    const rows = await this.read<{
      row_id: string;
      thread_id: string;
      call_id: string;
      at: Date | string | null;
      item: unknown;
    }>(`
      SELECT
        m.id::text AS row_id,
        m.thread_id,
        COALESCE(m.raw_event->'event'->'item'->>'id', m.raw_event->'event'->'item'->>'call_id') AS call_id,
        COALESCE(m.event_at, m.ingested_at) AS at,
        m.raw_event->'event'->'item' AS item
      FROM agent_transcript_messages m
      WHERE m.thread_id = ${ threadParam }
        AND m.event_type = 'cli_event'
        AND ((m.raw_event -> 'event') ->> 'type') IN ('assistant', 'user', 'item.started', 'item.completed')
        AND ((m.raw_event -> 'event') ->> 'type') = 'item.completed'
        ${ extra.join(' ') }
        AND COALESCE(m.raw_event->'event'->'item'->>'id', m.raw_event->'event'->'item'->>'call_id') = ${ callIdParam }
      ORDER BY COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC
      LIMIT 1
    `, p.values, timeoutMs);

    const row = rows[0];
    if (!row || !row.item || typeof row.item !== 'object' || Array.isArray(row.item)) {
      return null;
    }
    return {
      rowId:    row.row_id,
      threadId: row.thread_id,
      callId:   row.call_id,
      at:       this.iso(row.at),
      item:     row.item as Record<string, unknown>,
    };
  }

  /**
   * Direct primary-key lookup of a single `conversation_messages` row (or
   * `seq_<n>` fallback when a message id contained `:`) with SQL wallet seals.
   */
  async fetchChatRowById(
    rowId: string,
    canonicalThreadId: string,
    throughIso: string | null,
    walletPattern: string,
    timeoutMs?: number,
    throughChatSeq?: string | null,
    isFrozenScope?: boolean,
  ): Promise<SingleChatRow | null> {
    if (!rowId) return null;
    if (
      rowId.startsWith('seq_')
      && this.isDigitString(rowId.slice(4))
      && this.isDigitString(throughChatSeq)
      && BigInt(rowId.slice(4)) > BigInt(throughChatSeq)
    ) {
      return null;
    }

    const p = new SqlParamList();
    const walletParam = p.add(walletPattern);
    const throughParam = throughIso ? p.add(throughIso) : null;
    const throughClause = throughParam ? `AND m.created_at <= ${ throughParam }::timestamptz` : '';
    const seqClause = this.isDigitString(throughChatSeq)
      ? `AND m.seq <= ${ p.add(throughChatSeq) }::bigint`
      : '';
    const freezeMode = throughParam !== null && (isFrozenScope === true || this.isDigitString(throughChatSeq));
    const chAlive = freezeMode
      ? `(ch.deleted_at IS NULL OR ch.deleted_at > ${ throughParam }::timestamptz)`
      : 'ch.deleted_at IS NULL';
    const aAlive = freezeMode
      ? `(a.deleted_at IS NULL OR a.deleted_at > ${ throughParam }::timestamptz)`
      : 'a.deleted_at IS NULL';
    const aThroughClause = throughParam ? `AND a.created_at <= ${ throughParam }::timestamptz` : '';
    const mAlive = freezeMode
      ? `(m.deleted_at IS NULL OR m.deleted_at > ${ throughParam }::timestamptz)`
      : 'm.deleted_at IS NULL';
    const postWatermarkToolMutation = freezeMode && throughParam !== null
      ? this.chatPostWatermarkToolMutationExpr('m', throughParam)
      : 'FALSE';

    let convCte = '';
    let matchPredicate: string;
    if (rowId.startsWith('seq_') && this.isDigitString(rowId.slice(4))) {
      const seqParam = p.add(rowId.slice(4));
      const threadParam = p.add(canonicalThreadId);
      convCte = `
      WITH matched_conv_ids AS (
        SELECT ch.id FROM conversation_history ch WHERE ${ chAlive } AND ch.id = ${ threadParam }
        UNION
        SELECT ch.id FROM conversation_history ch WHERE ${ chAlive } AND ch.thread_id = ${ threadParam }
        UNION
        SELECT ch.id FROM conversation_history ch WHERE ${ chAlive } AND ch.thread_state->'thread'->>'backendThreadId' = ${ threadParam }
      )`;
      matchPredicate = `m.conversation_id IN (SELECT id FROM matched_conv_ids) AND m.seq = ${ seqParam }::bigint`;
    } else {
      matchPredicate = `m.id = ${ p.add(rowId) }`;
    }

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
      tool_name: string | null;
      call_id: string | null;
      content: string | null;
      call_json: unknown;
      tool_result: unknown;
    }>(`
      ${ convCte }
      SELECT
        m.id AS message_id,
        m.seq::text AS seq,
        m.conversation_id,
        COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id) AS thread_id,
        COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id) AS transcript_thread_id,
        ch.agent_id,
        m.role,
        m.kind,
        m.created_at AS at,
        m.tool_name,
        m.tool_call_id AS call_id,
        CASE
          WHEN m.tool_name IS NOT NULL AND ${ postWatermarkToolMutation } THEN NULL::text
          ELSE m.content
        END AS content,
        call.value AS call_json,
        CASE
          WHEN m.tool_name IS NOT NULL AND ${ postWatermarkToolMutation } THEN NULL::jsonb
          ELSE m.tool_result
        END AS tool_result
      FROM conversation_messages m
      JOIN conversation_history ch ON ch.id = m.conversation_id
      LEFT JOIN LATERAL (
        SELECT a.tool_calls
        FROM conversation_messages a
        WHERE m.tool_name IS NOT NULL
          AND jsonb_typeof(m.tool_calls) IS DISTINCT FROM 'array'
          AND m.tool_call_id IS NOT NULL
          AND a.conversation_id = m.conversation_id
          AND ${ aAlive }
          ${ aThroughClause }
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
        ORDER BY (c.value->>'id' = m.tool_call_id) DESC NULLS LAST
        LIMIT 1
      ) call ON TRUE
      WHERE ${ matchPredicate }
        AND ${ mAlive }
        AND ${ chAlive }
        ${ throughClause }
        ${ seqClause }
        AND NOT (
          concat_ws(
            ' ',
            ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url,
            m.tool_name, m.content, m.tool_calls::text, call.value::text, m.tool_result::text
          ) ~* ${ walletParam }
        )
        AND (
          m.tool_call_id IS NULL
          OR ${ this.chatWalletIdSeal(
            "COALESCE(NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), ''), NULLIF(btrim(ch.thread_id), ''), ch.id)",
            "COALESCE(NULLIF(btrim(ch.thread_id), ''), ch.id)",
            'm.conversation_id',
            'm.tool_call_id',
          ) }
        )
      LIMIT 1
    `, p.values, timeoutMs);

    const row = rows[0];
    if (!row) return null;
    return {
      messageId:          row.message_id,
      seq:                row.seq,
      conversationId:     row.conversation_id,
      threadId:           row.thread_id,
      transcriptThreadId: row.transcript_thread_id,
      agentId:            row.agent_id,
      role:               row.role,
      kind:               row.kind,
      at:                 this.iso(row.at),
      toolName:           row.tool_name,
      callId:             row.call_id,
      content:            row.content,
      callJson:           row.call_json ?? null,
      toolResult:         row.tool_result ?? null,
    };
  }

  /**
   * Direct primary-key lookup of a single `agent_jobs` + `agent_job_tasks` row
   * for `SessionActionDetailService` with SQL wallet seal. Never references
   * `agent_job_tasks.error`.
   */
  async fetchJobTaskByKey(
    jobId: string,
    taskIndex: number,
    throughIso: string | null,
    walletPattern: string,
    timeoutMs?: number,
  ): Promise<JobLifecycleTelemetryRow | null> {
    if (!jobId) return null;

    const p = new SqlParamList();
    const jobParam = p.add(jobId);
    const taskIndexParam = p.add(Math.max(0, Math.floor(taskIndex)));
    const walletParam = p.add(walletPattern);
    const throughClause = throughIso ? `AND j.created_at <= ${ p.add(throughIso) }::timestamptz` : '';

    const rows = await this.read<{
      job_id: string;
      task_index: number | string | null;
      thread_id: string | null;
      parent_thread_id: string | null;
      parent_job_id: string | null;
      agent_id: string | null;
      label: string | null;
      task_status: string | null;
      job_status: string | null;
      completion_status: string | null;
      summary: string | null;
      stop_reason: string | null;
      wait_reason: string | null;
      job_error: string | null;
      job_stop_reason: string | null;
      created_at: Date | string | null;
      started_at_ms: number | string | null;
      finished_at: Date | string | null;
      finished_at_ms: number | string | null;
      returned_at_ms: number | string | null;
    }>(`
      SELECT
        j.job_id,
        t.task_index,
        NULLIF(btrim(t.thread_id), '') AS thread_id,
        j.parent_thread_id,
        j.parent_job_id,
        COALESCE(t.agent_id, j.parent_agent_id) AS agent_id,
        t.label,
        t.task_status,
        j.status AS job_status,
        t.completion_status,
        t.summary,
        t.stop_reason,
        t.wait_reason,
        j.error AS job_error,
        j.stop_reason AS job_stop_reason,
        j.created_at,
        t.started_at_ms,
        j.finished_at,
        t.finished_at_ms,
        t.returned_at_ms
      FROM agent_jobs j
      LEFT JOIN agent_job_tasks t
        ON t.job_id = j.job_id
       AND t.task_index = ${ taskIndexParam }::int
      WHERE j.job_id = ${ jobParam }
        ${ throughClause }
        AND NOT (
          concat_ws(' ', t.label, t.summary, t.stop_reason, t.wait_reason, j.error, j.stop_reason, j.results::text) ~* ${ walletParam }
        )
      LIMIT 1
    `, p.values, timeoutMs);

    const row = rows[0];
    if (!row) return null;
    return {
      jobId:            row.job_id,
      taskIndex:        row.task_index === null || row.task_index === undefined ? null : Number(row.task_index),
      threadId:         row.thread_id,
      parentThreadId:   row.parent_thread_id,
      parentJobId:      row.parent_job_id,
      agentId:          row.agent_id,
      label:            row.label,
      taskStatus:       row.task_status,
      jobStatus:        row.job_status,
      completionStatus: row.completion_status,
      summary:          row.summary,
      stopReason:       row.stop_reason,
      waitReason:       row.wait_reason,
      jobError:         row.job_error,
      jobStopReason:    row.job_stop_reason,
      createdAt:        this.iso(row.created_at),
      startedAtMs:      this.nullableNumber(row.started_at_ms),
      finishedAt:       this.iso(row.finished_at),
      finishedAtMs:     this.nullableNumber(row.finished_at_ms),
      returnedAtMs:     this.nullableNumber(row.returned_at_ms),
    };
  }

  /**
   * Verifies whether a candidate thread/job set is crypto-wallet-origin across
   * `conversation_history`, `agent_jobs`/`agent_job_tasks` (never referencing
   * `agent_job_tasks.error`), and `agent_transcript_cursors`, returning
   * resolved thread aliases and persisted `wallet_call_ids`.
   */
  async fetchThreadWalletContext(
    threadIds: readonly string[],
    jobIds: readonly string[],
    throughIso: string,
    walletPattern: string,
    timeoutMs?: number,
  ): Promise<ThreadWalletContextResult> {
    const cleanThreads = this.cleanIds(threadIds);
    const cleanJobs = this.cleanIds(jobIds);
    const aliases = new Set<string>(cleanThreads);
    const walletCallIds = new Set<string>();
    let walletOriginDetected = false;

    // Phase 1: resolve conversation_history aliases and wallet-origin flags first.
    if (cleanThreads.length > 0) {
      const convRows = await this.read<{
        id: string;
        thread_id: string | null;
        backend_thread_id: string | null;
        wallet_origin_sql: boolean | null;
      }>(`
        WITH matched_ids AS (
          SELECT ch.id FROM conversation_history ch WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $3::timestamptz) AND ch.id = ANY($1::text[])
          UNION
          SELECT ch.id FROM conversation_history ch WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $3::timestamptz) AND ch.thread_id = ANY($1::text[])
          UNION
          SELECT ch.id FROM conversation_history ch WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $3::timestamptz) AND ch.thread_state->'thread'->>'backendThreadId' = ANY($1::text[])
        )
        SELECT
          ch.id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id,
          (concat_ws(' ', ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url) ~* $2) AS wallet_origin_sql
        FROM conversation_history ch
        JOIN matched_ids m ON m.id = ch.id
      `, [cleanThreads, walletPattern, throughIso], timeoutMs);

      for (const row of convRows) {
        aliases.add(row.id);
        if (row.thread_id) aliases.add(row.thread_id);
        if (row.backend_thread_id) aliases.add(row.backend_thread_id);
        if (row.wallet_origin_sql === true) walletOriginDetected = true;
      }
    }

    // Phase 2: query agent_jobs/agent_job_tasks using expanded conversation aliases and jobs.
    const aliasesAfterConv = [...aliases];
    if (cleanJobs.length > 0 || aliasesAfterConv.length > 0) {
      const jobRows = await this.read<{
        thread_id: string | null;
        wallet_origin_sql: boolean | null;
      }>(`
        WITH matched_jobs AS (
          SELECT j.job_id FROM agent_jobs j WHERE j.job_id = ANY($1::text[]) AND j.created_at <= $3::timestamptz
          UNION
          SELECT t.job_id FROM agent_job_tasks t JOIN agent_jobs j ON j.job_id = t.job_id
          WHERE t.thread_id = ANY($2::text[]) AND j.created_at <= $3::timestamptz
        )
        SELECT
          NULLIF(btrim(t.thread_id), '') AS thread_id,
          (concat_ws(' ', t.label, t.summary, t.stop_reason, t.wait_reason, j.error, j.stop_reason, j.results::text) ~* $4) AS wallet_origin_sql
        FROM matched_jobs mj
        JOIN agent_jobs j ON j.job_id = mj.job_id
        LEFT JOIN agent_job_tasks t ON t.job_id = j.job_id
      `, [cleanJobs, aliasesAfterConv, throughIso, walletPattern], timeoutMs);

      for (const row of jobRows) {
        if (row.thread_id) aliases.add(row.thread_id);
        if (row.wallet_origin_sql === true) walletOriginDetected = true;
      }
    }

    // Phase 3: query agent_transcript_cursors using the complete expanded alias set.
    const allAliases = [...aliases];
    if (allAliases.length > 0) {
      const cursorRows = await this.read<{
        skipped_wallet: number | string | null;
        wallet_call_ids: string[] | null;
        has_transcript_rows: boolean | null;
      }>(`
        SELECT
          c.skipped_wallet,
          c.wallet_call_ids,
          EXISTS (
            SELECT 1
            FROM agent_transcript_messages m
            WHERE m.thread_id = c.thread_id
              AND COALESCE(m.event_at, m.ingested_at) <= $2::timestamptz
          ) AS has_transcript_rows
        FROM agent_transcript_cursors c
        WHERE c.thread_id = ANY($1::text[])
      `, [allAliases, throughIso], timeoutMs);

      let skippedWalletTotal = 0;
      let hasAnyTranscript = false;
      for (const row of cursorRows) {
        skippedWalletTotal += Number(row.skipped_wallet ?? 0);
        hasAnyTranscript = hasAnyTranscript || row.has_transcript_rows === true;
        if (Array.isArray(row.wallet_call_ids)) {
          for (const callId of row.wallet_call_ids) {
            if (callId) walletCallIds.add(callId);
          }
        }
      }
      if (skippedWalletTotal > 0 && !hasAnyTranscript) {
        walletOriginDetected = true;
      }
    }

    return {
      walletOriginDetected,
      aliases:       allAliases,
      walletCallIds: [...walletCallIds],
    };
  }

  /**
   * SQL wallet-call-id seal matching `agent_transcript_cursors.wallet_call_ids`
   * (exact, or `-<id>` scoped suffix in either direction).
   * Parenthesizes `threadExpr` and `callIdExpr` so PostgreSQL `||` never binds
   * more tightly than JSONB `->`/`->>` operators.
   */
  private walletIdSeal(threadExpr: string, callIdExpr: string): string {
    const thread = `(${ threadExpr })`;
    const callId = `(${ callIdExpr })`;
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_cursors wc
      CROSS JOIN LATERAL unnest(wc.wallet_call_ids) AS w(id)
      WHERE wc.thread_id = ${ thread }
        AND ${ callId } IS NOT NULL
        AND (
          ${ callId } = w.id
          OR right(${ callId }, length(w.id) + 1) = '-' || (regexp_replace(w.id, '[^A-Za-z0-9_.-]', '-', 'g'))
          OR right(w.id, length(${ callId }) + 1) = '-' || ${ callId }
        )
    )`;
  }

  /**
   * SQL wallet-call-id seal for chat tool rows (`tool_` prefix stripped, checked
   * against transcript thread, chat thread, and conversation_id).
   * Parenthesizes all injected expressions for PostgreSQL `||` vs `->`/`->>` safety.
   */
  private chatWalletIdSeal(
    transcriptThreadExpr: string,
    threadExpr: string,
    conversationIdExpr: string,
    callIdExpr: string,
  ): string {
    const transcriptThread = `(${ transcriptThreadExpr })`;
    const thread = `(${ threadExpr })`;
    const conversationId = `(${ conversationIdExpr })`;
    const callId = `(${ callIdExpr })`;
    const normalized = `(regexp_replace(${ callId }, '^tool_', ''))`;
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_cursors wc
      CROSS JOIN LATERAL unnest(wc.wallet_call_ids) AS w(id)
      WHERE wc.thread_id IN (${ transcriptThread }, ${ thread }, ${ conversationId })
        AND ${ callId } IS NOT NULL
        AND (
          ${ normalized } = w.id
          OR right(${ normalized }, length(w.id) + 1) = '-' || (regexp_replace(w.id, '[^A-Za-z0-9_.-]', '-', 'g'))
          OR right(w.id, length(${ normalized }) + 1) = '-' || ${ normalized }
        )
    )`;
  }

  /**
   * MF-3 post-watermark `tool_result` masking predicate for frozen-scope chat reads.
   *
   * Masks `tool_result` ONLY when:
   * - the row was updated after `through` AND NOT purely by a post-freeze soft-delete
   *   (`updated_at > through AND (deleted_at IS NULL OR updated_at < deleted_at)`), OR
   * - `tool_result` JSON carries an explicit `completedAt` or `finishedAt` strictly `> through`
   *   (wrapped in `CASE WHEN` so PostgreSQL never evaluates `::timestamptz` or `to_timestamp` on
   *   malformed or out-of-range strings).
   */
  private chatPostWatermarkToolMutationExpr(alias: string, throughParam: string): string {
    const safeIsoRe = '^[1-9][0-9]{3}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))[T ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]+)?(Z|[+-](0[0-9]|1[0-5]):[0-5][0-9])$';
    const safeEpochMsRe = '^[0-9]{12,15}$';
    const checkJsonTs = (key: string): string => {
      const expr = `NULLIF(btrim(${ alias }.tool_result->>'${ key }'), '')`;
      return `(
          CASE
            WHEN ${ expr } ~ '${ safeIsoRe }' THEN (${ expr })::timestamptz > ${ throughParam }::timestamptz
            WHEN ${ expr } ~ '${ safeEpochMsRe }' THEN to_timestamp(((${ expr })::double precision) / 1000.0) > ${ throughParam }::timestamptz
            ELSE FALSE
          END
        )`;
    };
    return `(
      (
        ${ alias }.updated_at > ${ throughParam }::timestamptz
        AND (${ alias }.deleted_at IS NULL OR ${ alias }.updated_at < ${ alias }.deleted_at)
      )
      OR (
        jsonb_typeof(${ alias }.tool_result) = 'object'
        AND (
          ${ checkJsonTs('completedAt') }
          OR ${ checkJsonTs('finishedAt') }
          OR ${ checkJsonTs('completed_at') }
          OR ${ checkJsonTs('finished_at') }
        )
      )
    )`;
  }

  /**
   * Computes a bounded per-batch row limit for multi-batch thread scans so
   * every 25-thread batch contributes its earliest rows before Node-side
   * chronological merging (preventing later batches from being starved).
   */
  private computePerBatchLimit(rowCap: number, batchCount: number, minPerBatch?: number): number {
    if (batchCount <= 1) return rowCap;
    const fairShare = Math.ceil(rowCap / batchCount);
    const floor = typeof minPerBatch === 'number' && Number.isFinite(minPerBatch)
      ? Math.max(1, Math.floor(minPerBatch))
      : 1;
    return Math.min(rowCap, Math.max(floor, fairShare));
  }

  /** Converts a JSONB expression into display text without wrapping JSON strings in quotes. */
  private textOf(expression: string): string {
    return `(CASE jsonb_typeof(${ expression }) WHEN 'string' THEN (${ expression }) #>> '{}' WHEN 'null' THEN NULL ELSE (${ expression })::text END)`;
  }

  private read<T>(sqlText: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
    const bounded = Math.max(
      SessionTelemetryRepository.MIN_TIMEOUT_MS,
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
    return typeof value === 'string' && value.length > 0 && SessionTelemetryRepository.DIGITS_RE.test(value);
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

  private parseStorageStub(
    value: unknown,
  ): { readonly truncated?: boolean; readonly original_byte_size?: number } | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const rec = value as Record<string, unknown>;
    return {
      truncated:          rec.truncated === true ? true : undefined,
      original_byte_size: typeof rec.original_byte_size === 'number' ? rec.original_byte_size : undefined,
    };
  }
}
