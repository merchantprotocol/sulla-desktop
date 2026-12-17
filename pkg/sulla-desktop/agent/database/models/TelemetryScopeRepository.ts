// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';

export type TelemetryScopeDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/** Single edge discovered by recursive seed/descendant graph resolution. */
export interface ScopeGraphEdgeRow {
  readonly threadId: string | null;
  readonly jobId: string | null;
  readonly parentThreadId: string | null;
  readonly parentJobId: string | null;
  readonly depth: number;
}

/** Result of recursive seed and descendant expansion. */
export interface ScopeGraphQueryResult {
  readonly edges: readonly ScopeGraphEdgeRow[];
  readonly depthCapHit: boolean;
  readonly rowCapHit: boolean;
  readonly scannedRows: number;
}

/** Conversation metadata and alias columns read from `conversation_history`. */
export interface ScopeConversationRow {
  readonly id: string;
  readonly threadId: string | null;
  readonly backendThreadId: string | null;
  readonly agentId: string | null;
  readonly title: string | null;
  readonly summary: string | null;
  readonly lastSummary: string | null;
  readonly lastMessagePreview: string | null;
  readonly url: string | null;
  readonly status: string | null;
  readonly createdAt: string | null;
  readonly closedAt: string | null;
  readonly lastActiveAt: string | null;
  readonly walletOriginSql: boolean;
}

/** Job and task metadata read from `agent_jobs` joined with `agent_job_tasks`. */
export interface ScopeJobTaskRow {
  readonly jobId: string;
  readonly taskIndex: number | null;
  readonly threadId: string | null;
  readonly parentThreadId: string | null;
  readonly parentJobId: string | null;
  readonly agentId: string | null;
  readonly label: string | null;
  readonly taskStatus: string | null;
  readonly jobStatus: string | null;
  readonly summary: string | null;
  readonly stopReason: string | null;
  readonly waitReason: string | null;
  readonly jobError: string | null;
  readonly jobStopReason: string | null;
  readonly createdAt: string | null;
  readonly startedAtMs: number | null;
  readonly finishedAt: string | null;
  readonly finishedAtMs: number | null;
  readonly walletOriginSql: boolean;
}

/** Wallet cursor status read from `agent_transcript_cursors` and `agent_transcript_messages`. */
export interface ScopeWalletCursorRow {
  readonly threadId: string;
  readonly skippedWallet: number;
  readonly walletCallIds: readonly string[];
  readonly hasTranscriptRows: boolean;
}

export interface ScopeGraphQueryParams {
  readonly seedIds: readonly string[];
  readonly throughIso: string;
  readonly depthCap: number;
  readonly rowCap: number;
  readonly timeoutMs?: number;
}

/**
 * Index-aligned SQL repository for telemetry scope expansion, alias lookup,
 * metadata hydration, and SQL-side crypto-wallet seal checks.
 *
 * Every query runs inside `withStatementTimeout` (5000 ms default). Recursive
 * traversal uses two separate `UNION` branches (`parent_thread_id` and
 * `parent_job_id`) with zero `OR` join predicates, and `agent_transcript_messages`
 * is never queried with `OR` + `ORDER BY`.
 */
export class TelemetryScopeRepository {
  private static readonly DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;
  private static readonly MIN_TIMEOUT_MS = 250;

  constructor(
    private readonly database: TelemetryScopeDatabase = postgresClient,
    private readonly statementTimeoutMs: number = TelemetryScopeRepository.DEFAULT_STATEMENT_TIMEOUT_MS,
  ) {}

  /**
   * Seeds ONLY from verified rows matching `seedIds` across `conversation_history`
   * (`id`, `thread_id`, `backendThreadId`), `agent_jobs`/`agent_job_tasks`
   * (`job_id` / `thread_id`, clamped to `created_at <= throughIso`), and
   * `agent_transcript_messages` (`thread_id`, clamped to `<= throughIso`), then
   * traverses descendants via two separate indexed `UNION` branches on
   * `agent_jobs.parent_thread_id` and `agent_jobs.parent_job_id`.
   */
  async findSeedAndDescendantGraph(params: ScopeGraphQueryParams): Promise<ScopeGraphQueryResult> {
    const seeds = this.cleanIds(params.seedIds);
    if (seeds.length === 0) {
      return { edges: [], depthCapHit: false, rowCapHit: false, scannedRows: 0 };
    }

    const depthCap = Math.max(0, Math.floor(params.depthCap));
    const rowCap = Math.max(1, Math.floor(params.rowCap));

    const rows = await this.read<{
      thread_id: string | null;
      job_id: string | null;
      parent_thread_id: string | null;
      parent_job_id: string | null;
      depth: number | string;
    }>(`
      WITH RECURSIVE seed_conv AS (
        SELECT
          ch.id AS conversation_id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id
        FROM conversation_history ch
        WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $2::timestamptz)
          AND (ch.created_at IS NULL OR ch.created_at <= $2::timestamptz)
          AND ch.id = ANY($1::text[])
        UNION
        SELECT
          ch.id AS conversation_id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id
        FROM conversation_history ch
        WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $2::timestamptz)
          AND (ch.created_at IS NULL OR ch.created_at <= $2::timestamptz)
          AND ch.thread_id = ANY($1::text[])
        UNION
        SELECT
          ch.id AS conversation_id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id
        FROM conversation_history ch
        WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $2::timestamptz)
          AND (ch.created_at IS NULL OR ch.created_at <= $2::timestamptz)
          AND ch.thread_state->'thread'->>'backendThreadId' = ANY($1::text[])
      ),
      seed_jobs_direct AS (
        SELECT j.job_id, j.parent_thread_id, j.parent_job_id
        FROM agent_jobs j
        WHERE j.job_id = ANY($1::text[])
          AND j.created_at <= $2::timestamptz
      ),
      seed_tasks AS (
        SELECT
          t.job_id,
          NULLIF(btrim(t.thread_id), '') AS thread_id,
          j.parent_thread_id,
          j.parent_job_id
        FROM agent_job_tasks t
        JOIN agent_jobs j ON j.job_id = t.job_id
        WHERE t.job_id = ANY($1::text[])
          AND j.created_at <= $2::timestamptz
        UNION
        SELECT
          t.job_id,
          NULLIF(btrim(t.thread_id), '') AS thread_id,
          j.parent_thread_id,
          j.parent_job_id
        FROM agent_job_tasks t
        JOIN agent_jobs j ON j.job_id = t.job_id
        WHERE t.thread_id = ANY($1::text[])
          AND j.created_at <= $2::timestamptz
      ),
      seed_transcripts AS (
        SELECT s AS thread_id
        FROM unnest($1::text[]) AS s
        WHERE EXISTS (
          SELECT 1
          FROM agent_transcript_messages m
          WHERE m.thread_id = s
            AND COALESCE(m.event_at, m.ingested_at) <= $2::timestamptz
        )
      ),
      seed_task_conv AS (
        SELECT
          ch.id AS conversation_id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id
        FROM conversation_history ch
        WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $2::timestamptz)
          AND ch.id IN (SELECT st.thread_id FROM seed_tasks st WHERE st.thread_id IS NOT NULL)
        UNION
        SELECT
          ch.id AS conversation_id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id
        FROM conversation_history ch
        WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $2::timestamptz)
          AND ch.thread_id IN (SELECT st.thread_id FROM seed_tasks st WHERE st.thread_id IS NOT NULL)
        UNION
        SELECT
          ch.id AS conversation_id,
          NULLIF(btrim(ch.thread_id), '') AS thread_id,
          NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id
        FROM conversation_history ch
        WHERE (ch.deleted_at IS NULL OR ch.deleted_at > $2::timestamptz)
          AND ch.thread_state->'thread'->>'backendThreadId' IN (SELECT st.thread_id FROM seed_tasks st WHERE st.thread_id IS NOT NULL)
      ),
      seed_roots AS (
        SELECT conversation_id AS thread_id, NULL::text AS job_id, NULL::text AS parent_thread_id, NULL::text AS parent_job_id
        FROM seed_conv WHERE conversation_id IS NOT NULL
        UNION
        SELECT thread_id, NULL::text, NULL::text, NULL::text FROM seed_conv WHERE thread_id IS NOT NULL
        UNION
        SELECT backend_thread_id, NULL::text, NULL::text, NULL::text FROM seed_conv WHERE backend_thread_id IS NOT NULL
        UNION
        SELECT conversation_id, NULL::text, NULL::text, NULL::text FROM seed_task_conv WHERE conversation_id IS NOT NULL
        UNION
        SELECT thread_id, NULL::text, NULL::text, NULL::text FROM seed_task_conv WHERE thread_id IS NOT NULL
        UNION
        SELECT backend_thread_id, NULL::text, NULL::text, NULL::text FROM seed_task_conv WHERE backend_thread_id IS NOT NULL
        UNION
        SELECT thread_id, NULL::text, NULL::text, NULL::text FROM seed_transcripts
        UNION
        SELECT st.thread_id, st.job_id, st.parent_thread_id, st.parent_job_id FROM seed_tasks st
        UNION
        SELECT NULL::text, sj.job_id, sj.parent_thread_id, sj.parent_job_id
        FROM seed_jobs_direct sj
        WHERE NOT EXISTS (SELECT 1 FROM seed_tasks st WHERE st.job_id = sj.job_id)
      ),
      tree(thread_id, job_id, parent_thread_id, parent_job_id, depth, visited_jobs) AS (
        SELECT
          sr.thread_id,
          sr.job_id,
          sr.parent_thread_id,
          sr.parent_job_id,
          0 AS depth,
          CASE WHEN sr.job_id IS NOT NULL THEN ARRAY[sr.job_id] ELSE ARRAY[]::text[] END AS visited_jobs
        FROM seed_roots sr
        UNION ALL
        SELECT
          NULLIF(btrim(t.thread_id), '') AS thread_id,
          child.job_id,
          child.parent_thread_id,
          child.parent_job_id,
          tree.depth + 1 AS depth,
          tree.visited_jobs || child.job_id
        FROM tree
        CROSS JOIN LATERAL (
          SELECT j.job_id, j.parent_thread_id, j.parent_job_id
          FROM agent_jobs j
          WHERE tree.thread_id IS NOT NULL
            AND j.parent_thread_id = tree.thread_id
            AND j.created_at <= $2::timestamptz
          UNION
          SELECT j.job_id, j.parent_thread_id, j.parent_job_id
          FROM agent_jobs j
          WHERE tree.job_id IS NOT NULL
            AND j.parent_job_id = tree.job_id
            AND j.created_at <= $2::timestamptz
        ) child
        LEFT JOIN agent_job_tasks t ON t.job_id = child.job_id
        WHERE tree.depth <= $3::int
          AND NOT (child.job_id = ANY(tree.visited_jobs))
      )
      SELECT DISTINCT thread_id, job_id, parent_thread_id, parent_job_id, depth
      FROM tree
      ORDER BY depth ASC, job_id ASC NULLS FIRST, thread_id ASC NULLS LAST
      LIMIT $4::int
    `, [seeds, params.throughIso, depthCap, rowCap + 1], params.timeoutMs);

    const rowCapHit = rows.length > rowCap;
    const bounded = rowCapHit ? rows.slice(0, rowCap) : rows;

    let depthCapHit = false;
    const edges: ScopeGraphEdgeRow[] = [];
    for (const row of bounded) {
      const depth = Number(row.depth ?? 0);
      if (depth > depthCap) {
        depthCapHit = true;
        continue;
      }
      edges.push({
        threadId:       row.thread_id,
        jobId:          row.job_id,
        parentThreadId: row.parent_thread_id,
        parentJobId:    row.parent_job_id,
        depth,
      });
    }

    return {
      edges,
      depthCapHit,
      rowCapHit,
      scannedRows: rows.length,
    };
  }

  /**
   * Fetches `conversation_history` rows matching any candidate thread/conversation/backend
   * alias via separate indexed `UNION` branches, with SQL-side wallet-origin classification
   * over `title`, `summary`, `last_summary`, `last_message_preview`, and `url`.
   */
  async fetchConversationMetadata(
    threadIds: readonly string[],
    walletPattern: string,
    timeoutMs?: number,
    throughIso?: string | null,
  ): Promise<ScopeConversationRow[]> {
    const ids = this.cleanIds(threadIds);
    if (ids.length === 0) return [];

    const effectiveThroughIso = typeof throughIso === 'string' && throughIso.trim().length > 0
      ? throughIso.trim()
      : null;
    const chAliveClause = effectiveThroughIso !== null
      ? '(ch.deleted_at IS NULL OR ch.deleted_at > $3::timestamptz)'
      : 'ch.deleted_at IS NULL';
    const queryParams = effectiveThroughIso !== null
      ? [ids, walletPattern, effectiveThroughIso]
      : [ids, walletPattern];

    const rows = await this.read<{
      id: string;
      thread_id: string | null;
      backend_thread_id: string | null;
      agent_id: string | null;
      title: string | null;
      summary: string | null;
      last_summary: string | null;
      last_message_preview: string | null;
      url: string | null;
      status: string | null;
      created_at: Date | string | null;
      closed_at: Date | string | null;
      last_active_at: Date | string | null;
      wallet_origin_sql: boolean | null;
    }>(`
      WITH matched_ids AS (
        SELECT ch.id FROM conversation_history ch WHERE ${ chAliveClause } AND ch.id = ANY($1::text[])
        UNION
        SELECT ch.id FROM conversation_history ch WHERE ${ chAliveClause } AND ch.thread_id = ANY($1::text[])
        UNION
        SELECT ch.id FROM conversation_history ch WHERE ${ chAliveClause } AND ch.thread_state->'thread'->>'backendThreadId' = ANY($1::text[])
      )
      SELECT
        ch.id,
        NULLIF(btrim(ch.thread_id), '') AS thread_id,
        NULLIF(btrim(ch.thread_state->'thread'->>'backendThreadId'), '') AS backend_thread_id,
        ch.agent_id,
        ch.title,
        ch.summary,
        ch.last_summary,
        ch.last_message_preview,
        ch.url,
        ch.status,
        ch.created_at,
        ch.closed_at,
        ch.last_active_at,
        (concat_ws(' ', ch.title, ch.summary, ch.last_summary, ch.last_message_preview, ch.url) ~* $2) AS wallet_origin_sql
      FROM conversation_history ch
      JOIN matched_ids m ON m.id = ch.id
    `, queryParams, timeoutMs);

    return rows.map(row => ({
      id:                 row.id,
      threadId:           row.thread_id,
      backendThreadId:    row.backend_thread_id,
      agentId:            row.agent_id,
      title:              row.title,
      summary:            row.summary,
      lastSummary:        row.last_summary,
      lastMessagePreview: row.last_message_preview,
      url:                row.url,
      status:             row.status,
      createdAt:          this.iso(row.created_at),
      closedAt:           this.iso(row.closed_at),
      lastActiveAt:       this.iso(row.last_active_at),
      walletOriginSql:    row.wallet_origin_sql === true,
    }));
  }

  /**
   * Fetches `agent_jobs` and `agent_job_tasks` metadata clamped to `throughIso`,
   * with SQL-side wallet-origin classification over `agent_job_tasks` (`label`,
   * `summary`, `stop_reason`, `wait_reason`) and `agent_jobs` (`error`,
   * `stop_reason`, `results::text`). Never references `agent_job_tasks.error`.
   */
  async fetchJobTaskMetadata(
    jobIds: readonly string[],
    threadIds: readonly string[],
    throughIso: string,
    walletPattern: string,
    timeoutMs?: number,
  ): Promise<ScopeJobTaskRow[]> {
    const cleanJobs = this.cleanIds(jobIds);
    const cleanThreads = this.cleanIds(threadIds);
    if (cleanJobs.length === 0 && cleanThreads.length === 0) return [];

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
      summary: string | null;
      stop_reason: string | null;
      wait_reason: string | null;
      job_error: string | null;
      job_stop_reason: string | null;
      created_at: Date | string | null;
      started_at_ms: number | string | null;
      finished_at: Date | string | null;
      finished_at_ms: number | string | null;
      wallet_origin_sql: boolean | null;
    }>(`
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
      )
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
        t.summary,
        t.stop_reason,
        t.wait_reason,
        j.error AS job_error,
        j.stop_reason AS job_stop_reason,
        j.created_at,
        t.started_at_ms,
        j.finished_at,
        t.finished_at_ms,
        (concat_ws(' ', t.label, t.summary, t.stop_reason, t.wait_reason, j.error, j.stop_reason, j.results::text) ~* $4) AS wallet_origin_sql
      FROM matched_jobs mj
      JOIN agent_jobs j ON j.job_id = mj.job_id
      LEFT JOIN agent_job_tasks t ON t.job_id = j.job_id
      ORDER BY j.created_at ASC, j.job_id ASC, t.task_index ASC NULLS FIRST
    `, [cleanJobs, cleanThreads, throughIso, walletPattern], timeoutMs);

    return rows.map(row => ({
      jobId:           row.job_id,
      taskIndex:       row.task_index === null || row.task_index === undefined ? null : Number(row.task_index),
      threadId:        row.thread_id,
      parentThreadId:  row.parent_thread_id,
      parentJobId:     row.parent_job_id,
      agentId:         row.agent_id,
      label:           row.label,
      taskStatus:      row.task_status,
      jobStatus:       row.job_status,
      summary:         row.summary,
      stopReason:      row.stop_reason,
      waitReason:      row.wait_reason,
      jobError:        row.job_error,
      jobStopReason:   row.job_stop_reason,
      createdAt:       this.iso(row.created_at),
      startedAtMs:     this.nullableNumber(row.started_at_ms),
      finishedAt:      this.iso(row.finished_at),
      finishedAtMs:    this.nullableNumber(row.finished_at_ms),
      walletOriginSql: row.wallet_origin_sql === true,
    }));
  }

  /**
   * Checks `agent_transcript_cursors` for wallet-sealed threads and tests on the
   * `(thread_id, id)` index whether any non-wallet transcript row exists at or
   * before `throughIso` (no `OR` predicate with `ORDER BY` on `agent_transcript_messages`).
   */
  async fetchWalletCursorStatus(
    threadIds: readonly string[],
    throughIso: string,
    timeoutMs?: number,
  ): Promise<ScopeWalletCursorRow[]> {
    const ids = this.cleanIds(threadIds);
    if (ids.length === 0) return [];

    const rows = await this.read<{
      thread_id: string;
      skipped_wallet: number | string | null;
      wallet_call_ids: string[] | null;
      has_transcript_rows: boolean | null;
    }>(`
      SELECT
        c.thread_id,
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
    `, [ids, throughIso], timeoutMs);

    return rows.map(row => ({
      threadId:          row.thread_id,
      skippedWallet:     Number(row.skipped_wallet ?? 0),
      walletCallIds:     Array.isArray(row.wallet_call_ids) ? row.wallet_call_ids.filter(Boolean) : [],
      hasTranscriptRows: row.has_transcript_rows === true,
    }));
  }

  private read<T>(sqlText: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
    const bounded = Math.max(
      TelemetryScopeRepository.MIN_TIMEOUT_MS,
      Math.min(timeoutMs ?? this.statementTimeoutMs, this.statementTimeoutMs),
    );
    return this.database.withStatementTimeout(bounded, () => this.database.query<T>(sqlText, params));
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
}
