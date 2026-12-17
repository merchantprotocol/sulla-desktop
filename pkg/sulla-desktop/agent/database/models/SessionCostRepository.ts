// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import { postgresClient, type PostgresClient } from '../PostgresClient';

/** Minimal database seam required by SessionCostRepository. */
export type SessionCostDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/** Configuration options for SessionCostRepository. */
export interface SessionCostRepositoryOptions {
  readonly statementTimeoutMs?: number;
  readonly threadBatchSize?: number;
  readonly defaultRowCap?: number;
}

/** Bounded batch query envelope returned by every cost repository read. */
export interface CostSourceBatchResult<T> {
  readonly rows: readonly T[];
  readonly scannedRows: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
}

/** Parameters for querying CLI usage and init transcript rows. */
export interface CliUsageQueryParams {
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly throughTranscriptId?: string | null;
  readonly rowCap?: number;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
}

/** Targeted projection of `cli_event` usage (`result`, `turn.completed`) and `system/init` rows. */
export interface CliUsageTranscriptRow {
  readonly id: string;
  readonly threadId: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly eventAt: string;
  readonly cliSessionId: string | null;
  readonly cliEventType: string;
  readonly cliEventSubtype: string | null;
  readonly eventModel: string | null;
  readonly eventUsage: Readonly<Record<string, unknown>> | null;
  readonly modelUsageKeys: readonly string[] | null;
}

/** Target descriptor for rare Claude `result` rows needing preceding `assistant` model lookup. */
export interface PrecedingAssistantModelTarget {
  readonly resultId: string;
  readonly threadId: string;
  readonly eventAt: string;
}

/** Parameters for targeted preceding `assistant` model lookups on `idx_agent_transcript_cli_tools`. */
export interface PrecedingAssistantModelQueryParams {
  readonly targets: readonly PrecedingAssistantModelTarget[];
  readonly batchSize?: number;
  readonly timeoutMs?: number;
}

/** Resolved preceding `assistant` model for a specific Claude `result` row ID. */
export interface PrecedingAssistantModelRow {
  readonly resultId: string;
  readonly assistantModel: string | null;
}

/** Parameters for querying non-error `llm_call` response rows with preceding request provider lookup. */
export interface LlmCallQueryParams {
  readonly threadIds: readonly string[];
  readonly throughIso: string;
  readonly throughTranscriptId?: string | null;
  readonly rowCap?: number;
  readonly batchSize?: number;
  readonly timeoutMs?: number;
}

/** Targeted projection of an `llm_call` response row enriched with preceding request metadata. */
export interface LlmCallTranscriptRow {
  readonly id: string;
  readonly threadId: string;
  readonly responseProvider: string | null;
  readonly requestProvider: string | null;
  readonly model: string | null;
  readonly eventAt: string;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
  readonly tokensUsed: number | null;
}

/** Parameters for primary-key lookup of `sulla_settings` aggregate fallback rows. */
export interface SettingsUsageFallbackQueryParams {
  readonly threadIds: readonly string[];
  readonly batchSize?: number;
  readonly timeoutMs?: number;
}

/** Raw `sulla_settings` row returned for a candidate fallback thread alias. */
export interface SettingsThreadUsageRow {
  readonly property: string;
  readonly queriedThreadId: string;
  readonly rawValue: unknown;
}

/** Injectable repository contract consumed by SessionCostService. */
export interface SessionCostDataStore {
  fetchCliUsageEvents(params: CliUsageQueryParams): Promise<CostSourceBatchResult<CliUsageTranscriptRow>>;
  fetchPrecedingAssistantModels(params: PrecedingAssistantModelQueryParams): Promise<CostSourceBatchResult<PrecedingAssistantModelRow>>;
  fetchLlmCallResponses(params: LlmCallQueryParams): Promise<CostSourceBatchResult<LlmCallTranscriptRow>>;
  fetchSettingsThreadUsageFallback(params: SettingsUsageFallbackQueryParams): Promise<CostSourceBatchResult<SettingsThreadUsageRow>>;
}

/**
 * Index-aligned, bounded SQL repository for session/job-tree/project cost accounting.
 *
 * - Runs every statement inside `withStatementTimeout` (5000 ms default).
 * - Batches thread IDs (25 per statement by default) with explicit row caps.
 * - Matches migration `0203` partial index predicates (`idx_agent_transcript_cli_usage`
 *   and `idx_agent_transcript_cli_tools`) and projects ONLY targeted JSONB leaves
 *   (never selecting `raw_event` whole).
 */
export class SessionCostRepository implements SessionCostDataStore {
  static readonly DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;
  static readonly MIN_TIMEOUT_MS = 250;
  static readonly DEFAULT_THREAD_BATCH_SIZE = 25;
  static readonly DEFAULT_ROW_CAP = 20_000;
  private static readonly SETTINGS_KEY_PREFIX = 'agent-thread-token-usage-v1:';
  private static readonly BIGINT_ID_RE = /^\d+$/;

  private readonly statementTimeoutMs: number;
  private readonly threadBatchSize: number;
  private readonly defaultRowCap: number;

  constructor(
    private readonly database: SessionCostDatabase = postgresClient,
    options?: SessionCostRepositoryOptions,
  ) {
    this.statementTimeoutMs = this.clampPositiveInt(
      options?.statementTimeoutMs,
      SessionCostRepository.DEFAULT_STATEMENT_TIMEOUT_MS,
      SessionCostRepository.MIN_TIMEOUT_MS,
    );
    this.threadBatchSize = this.clampPositiveInt(
      options?.threadBatchSize,
      SessionCostRepository.DEFAULT_THREAD_BATCH_SIZE,
      1,
    );
    this.defaultRowCap = this.clampPositiveInt(
      options?.defaultRowCap,
      SessionCostRepository.DEFAULT_ROW_CAP,
      1,
    );
  }

  /** Computes the exact `sulla_settings` primary key used by `AgentThreadTokenUsageService`. */
  static settingsKeyForThread(threadId: string): string {
    const digest = createHash('sha256').update(threadId).digest('hex');
    return `${ SessionCostRepository.SETTINGS_KEY_PREFIX }${ digest }`;
  }

  /**
   * Fetches `cli_event` usage (`result`, `turn.completed`) and `system/init` rows
   * using the exact partial index predicate from migration `0203` (`idx_agent_transcript_cli_usage`),
   * projecting only targeted JSONB leaves.
   */
  async fetchCliUsageEvents(params: CliUsageQueryParams): Promise<CostSourceBatchResult<CliUsageTranscriptRow>> {
    const threadIds = this.cleanIds(params.threadIds);
    if (threadIds.length === 0) {
      return { rows: [], scannedRows: 0, truncated: false, timedOut: false };
    }

    const rowCap = this.clampPositiveInt(params.rowCap, this.defaultRowCap, 1);
    const batchSize = this.clampPositiveInt(params.batchSize, this.threadBatchSize, 1);
    const throughId = this.normalizeBigIntId(params.throughTranscriptId);

    const rows: CliUsageTranscriptRow[] = [];
    let scannedRows = 0;
    let truncated = false;
    let timedOut = false;

    for (const batch of this.chunk(threadIds, batchSize)) {
      const remaining = rowCap - rows.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      const sqlParams: unknown[] = [batch, params.throughIso];
      let idFilterSql = '';
      if (throughId !== null) {
        sqlParams.push(throughId);
        idFilterSql = `AND id <= $${ sqlParams.length }::bigint`;
      }
      sqlParams.push(remaining + 1);
      const limitParamIndex = sqlParams.length;

      const sqlText = `
        SELECT
          id::text AS id,
          thread_id,
          NULLIF(btrim(provider), '') AS provider,
          NULLIF(btrim(model), '') AS model,
          COALESCE(event_at, ingested_at) AS event_at,
          COALESCE(
            NULLIF(btrim(raw_event->>'cli_session_id'), ''),
            NULLIF(btrim(raw_event->'event'->>'session_id'), '')
          ) AS cli_session_id,
          raw_event->'event'->>'type' AS cli_event_type,
          raw_event->'event'->>'subtype' AS cli_event_subtype,
          NULLIF(btrim(raw_event->'event'->>'model'), '') AS event_model,
          raw_event->'event'->'usage' AS event_usage,
          CASE
            WHEN jsonb_typeof(raw_event->'event'->'modelUsage') = 'object'
            THEN ARRAY(SELECT jsonb_object_keys(raw_event->'event'->'modelUsage'))
            ELSE NULL
          END AS model_usage_keys
        FROM agent_transcript_messages
        WHERE thread_id = ANY($1::text[])
          AND event_type = 'cli_event'
          AND (
            ((raw_event -> 'event') ->> 'type') IN ('result', 'turn.completed')
            OR (
              ((raw_event -> 'event') ->> 'type') = 'system'
              AND ((raw_event -> 'event') ->> 'subtype') = 'init'
            )
          )
          AND COALESCE(event_at, ingested_at) <= $2::timestamptz
          ${ idFilterSql }
        ORDER BY COALESCE(event_at, ingested_at) ASC, id ASC
        LIMIT $${ limitParamIndex }::int
      `;

      const batchOutcome = await this.readBatch<{
        id: string | number;
        thread_id: string;
        provider: string | null;
        model: string | null;
        event_at: Date | string | null;
        cli_session_id: string | null;
        cli_event_type: string | null;
        cli_event_subtype: string | null;
        event_model: string | null;
        event_usage: unknown;
        model_usage_keys: string[] | null;
      }>(sqlText, sqlParams, params.timeoutMs);

      if (batchOutcome.timedOut) {
        timedOut = true;
        continue;
      }

      scannedRows += batchOutcome.rows.length;
      const hitCapInBatch = batchOutcome.rows.length > remaining;
      const bounded = hitCapInBatch ? batchOutcome.rows.slice(0, remaining) : batchOutcome.rows;

      for (const raw of bounded) {
        if (!raw.cli_event_type) continue;
        rows.push({
          id:              String(raw.id),
          threadId:        raw.thread_id,
          provider:        this.nullableString(raw.provider),
          model:           this.nullableString(raw.model),
          eventAt:         this.iso(raw.event_at) ?? params.throughIso,
          cliSessionId:    this.nullableString(raw.cli_session_id),
          cliEventType:    raw.cli_event_type,
          cliEventSubtype: this.nullableString(raw.cli_event_subtype),
          eventModel:      this.nullableString(raw.event_model),
          eventUsage:      this.parseJsonRecord(raw.event_usage),
          modelUsageKeys:  this.parseStringArray(raw.model_usage_keys),
        });
      }

      if (hitCapInBatch) {
        truncated = true;
        break;
      }
    }

    return { rows, scannedRows, truncated, timedOut };
  }

  /**
   * Targeted 1-row LATERAL lookup of the preceding `assistant` row's model on
   * `idx_agent_transcript_cli_tools` ONLY for rare Claude `result` rows whose
   * model remained empty/generic across all primary resolution tiers.
   */
  async fetchPrecedingAssistantModels(
    params: PrecedingAssistantModelQueryParams,
  ): Promise<CostSourceBatchResult<PrecedingAssistantModelRow>> {
    const targets = params.targets.filter(
      target => this.normalizeBigIntId(target.resultId) !== null && target.threadId.trim().length > 0,
    );
    if (targets.length === 0) {
      return { rows: [], scannedRows: 0, truncated: false, timedOut: false };
    }

    const batchSize = this.clampPositiveInt(params.batchSize, this.threadBatchSize, 1);
    const rows: PrecedingAssistantModelRow[] = [];
    let scannedRows = 0;
    let timedOut = false;

    for (const batch of this.chunk(targets, batchSize)) {
      const threadIds = batch.map(item => item.threadId.trim());
      const eventAts = batch.map(item => item.eventAt);
      const resultIds = batch.map(item => item.resultId.trim());

      const sqlText = `
        SELECT
          t.result_id::text AS result_id,
          a.assistant_model
        FROM unnest($1::text[], $2::timestamptz[], $3::bigint[]) AS t(thread_id, event_at, result_id)
        LEFT JOIN LATERAL (
          SELECT NULLIF(btrim(m.raw_event->'event'->'message'->>'model'), '') AS assistant_model
          FROM agent_transcript_messages m
          WHERE m.thread_id = t.thread_id
            AND m.event_type = 'cli_event'
            AND ((m.raw_event -> 'event') ->> 'type') IN ('assistant', 'user', 'item.started', 'item.completed')
            AND ((m.raw_event -> 'event') ->> 'type') = 'assistant'
            AND m.id < t.result_id
            AND COALESCE(m.event_at, m.ingested_at) <= t.event_at + INTERVAL '1 millisecond'
            AND NULLIF(btrim(m.raw_event->'event'->'message'->>'model'), '') IS NOT NULL
            AND btrim(m.raw_event->'event'->'message'->>'model') NOT LIKE '<%'
          ORDER BY COALESCE(m.event_at, m.ingested_at) DESC, m.id DESC
          LIMIT 1
        ) a ON true
      `;

      const batchOutcome = await this.readBatch<{
        result_id: string | number;
        assistant_model: string | null;
      }>(sqlText, [threadIds, eventAts, resultIds], params.timeoutMs);

      if (batchOutcome.timedOut) {
        timedOut = true;
        continue;
      }

      scannedRows += batchOutcome.rows.length;
      for (const raw of batchOutcome.rows) {
        rows.push({
          resultId:       String(raw.result_id),
          assistantModel: this.nullableString(raw.assistant_model),
        });
      }
    }

    return { rows, scannedRows, truncated: false, timedOut };
  }

  /**
   * Fetches non-error `llm_call` response rows carrying at least one finite positive
   * token count (`promptTokens`, `completionTokens`, `tokensUsed`), resolving omitted
   * response `provider` via a bounded 10-minute preceding `request` LATERAL lookup
   * (preferring matching model).
   */
  async fetchLlmCallResponses(params: LlmCallQueryParams): Promise<CostSourceBatchResult<LlmCallTranscriptRow>> {
    const threadIds = this.cleanIds(params.threadIds);
    if (threadIds.length === 0) {
      return { rows: [], scannedRows: 0, truncated: false, timedOut: false };
    }

    const rowCap = this.clampPositiveInt(params.rowCap, this.defaultRowCap, 1);
    const batchSize = this.clampPositiveInt(params.batchSize, this.threadBatchSize, 1);
    const throughId = this.normalizeBigIntId(params.throughTranscriptId);

    const rows: LlmCallTranscriptRow[] = [];
    let scannedRows = 0;
    let truncated = false;
    let timedOut = false;

    for (const batch of this.chunk(threadIds, batchSize)) {
      const remaining = rowCap - rows.length;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      const sqlParams: unknown[] = [batch, params.throughIso];
      let idFilterSql = '';
      if (throughId !== null) {
        sqlParams.push(throughId);
        idFilterSql = `AND m.id <= $${ sqlParams.length }::bigint`;
      }
      sqlParams.push(remaining + 1);
      const limitParamIndex = sqlParams.length;

      const sqlText = `
        SELECT
          m.id::text AS id,
          m.thread_id,
          COALESCE(
            NULLIF(btrim(m.provider), ''),
            NULLIF(btrim(m.raw_event->>'provider'), '')
          ) AS response_provider,
          req.request_provider,
          COALESCE(
            NULLIF(btrim(m.model), ''),
            NULLIF(btrim(m.raw_event->>'model'), ''),
            req.request_model
          ) AS model,
          COALESCE(m.event_at, m.ingested_at) AS event_at,
          m.raw_event->>'promptTokens' AS prompt_tokens,
          m.raw_event->>'completionTokens' AS completion_tokens,
          m.raw_event->>'tokensUsed' AS tokens_used
        FROM agent_transcript_messages m
        LEFT JOIN LATERAL (
          SELECT
            COALESCE(
              NULLIF(btrim(r.provider), ''),
              NULLIF(btrim(r.raw_event->>'provider'), '')
            ) AS request_provider,
            COALESCE(
              NULLIF(btrim(r.model), ''),
              NULLIF(btrim(r.raw_event->>'model'), '')
            ) AS request_model
          FROM agent_transcript_messages r
          WHERE r.thread_id = m.thread_id
            AND r.event_type = 'llm_call'
            AND r.raw_event->>'direction' = 'request'
            AND COALESCE(r.event_at, r.ingested_at) <= COALESCE(m.event_at, m.ingested_at)
            AND COALESCE(r.event_at, r.ingested_at) >= COALESCE(m.event_at, m.ingested_at) - INTERVAL '10 minutes'
            AND r.id < m.id
          ORDER BY
            CASE
              WHEN COALESCE(NULLIF(btrim(r.model), ''), NULLIF(btrim(r.raw_event->>'model'), ''))
                 = COALESCE(NULLIF(btrim(m.model), ''), NULLIF(btrim(m.raw_event->>'model'), ''))
              THEN 0
              ELSE 1
            END ASC,
            COALESCE(r.event_at, r.ingested_at) DESC,
            r.id DESC
          LIMIT 1
        ) req ON true
        WHERE m.thread_id = ANY($1::text[])
          AND m.event_type = 'llm_call'
          AND m.raw_event->>'direction' = 'response'
          AND m.raw_event->>'error' IS NULL
          AND COALESCE(m.event_at, m.ingested_at) <= $2::timestamptz
          ${ idFilterSql }
          AND (
            (jsonb_typeof(m.raw_event->'promptTokens') = 'number' AND (m.raw_event->>'promptTokens')::double precision > 0)
            OR (jsonb_typeof(m.raw_event->'completionTokens') = 'number' AND (m.raw_event->>'completionTokens')::double precision > 0)
            OR (jsonb_typeof(m.raw_event->'tokensUsed') = 'number' AND (m.raw_event->>'tokensUsed')::double precision > 0)
          )
        ORDER BY COALESCE(m.event_at, m.ingested_at) ASC, m.id ASC
        LIMIT $${ limitParamIndex }::int
      `;

      const batchOutcome = await this.readBatch<{
        id: string | number;
        thread_id: string;
        response_provider: string | null;
        request_provider: string | null;
        model: string | null;
        event_at: Date | string | null;
        prompt_tokens: number | string | null;
        completion_tokens: number | string | null;
        tokens_used: number | string | null;
      }>(sqlText, sqlParams, params.timeoutMs);

      if (batchOutcome.timedOut) {
        timedOut = true;
        continue;
      }

      scannedRows += batchOutcome.rows.length;
      const hitCapInBatch = batchOutcome.rows.length > remaining;
      const bounded = hitCapInBatch ? batchOutcome.rows.slice(0, remaining) : batchOutcome.rows;

      for (const raw of bounded) {
        rows.push({
          id:               String(raw.id),
          threadId:         raw.thread_id,
          responseProvider: this.nullableString(raw.response_provider),
          requestProvider:  this.nullableString(raw.request_provider),
          model:            this.nullableString(raw.model),
          eventAt:          this.iso(raw.event_at) ?? params.throughIso,
          promptTokens:     this.parseNonNegativeInt(raw.prompt_tokens),
          completionTokens: this.parseNonNegativeInt(raw.completion_tokens),
          tokensUsed:       this.parseNonNegativeInt(raw.tokens_used),
        });
      }

      if (hitCapInBatch) {
        truncated = true;
        break;
      }
    }

    return { rows, scannedRows, truncated, timedOut };
  }

  /**
   * Primary-key lookup of `sulla_settings` aggregate token-usage entries for
   * surviving non-wallet threads that had zero timestamped transcript usage rows.
   */
  async fetchSettingsThreadUsageFallback(
    params: SettingsUsageFallbackQueryParams,
  ): Promise<CostSourceBatchResult<SettingsThreadUsageRow>> {
    const threadIds = this.cleanIds(params.threadIds);
    if (threadIds.length === 0) {
      return { rows: [], scannedRows: 0, truncated: false, timedOut: false };
    }

    const batchSize = this.clampPositiveInt(params.batchSize, this.threadBatchSize, 1);
    const rows: SettingsThreadUsageRow[] = [];
    let scannedRows = 0;
    let timedOut = false;

    for (const batch of this.chunk(threadIds, batchSize)) {
      const threadIdByProperty = new Map<string, string>();
      const properties: string[] = [];
      for (const threadId of batch) {
        const property = SessionCostRepository.settingsKeyForThread(threadId);
        if (!threadIdByProperty.has(property)) {
          threadIdByProperty.set(property, threadId);
          properties.push(property);
        }
      }

      const sqlText = `
        SELECT property, value
        FROM sulla_settings
        WHERE property = ANY($1::text[])
      `;

      const batchOutcome = await this.readBatch<{
        property: string;
        value: unknown;
      }>(sqlText, [properties], params.timeoutMs);

      if (batchOutcome.timedOut) {
        timedOut = true;
        continue;
      }

      scannedRows += batchOutcome.rows.length;
      for (const raw of batchOutcome.rows) {
        const queriedThreadId = threadIdByProperty.get(raw.property);
        if (!queriedThreadId) continue;
        rows.push({
          property:        raw.property,
          queriedThreadId,
          rawValue:        raw.value,
        });
      }
    }

    return { rows, scannedRows, truncated: false, timedOut };
  }

  private async readBatch<T>(
    sqlText: string,
    sqlParams: unknown[],
    timeoutMs?: number,
  ): Promise<{ readonly rows: T[]; readonly timedOut: boolean }> {
    const bounded = Math.max(
      SessionCostRepository.MIN_TIMEOUT_MS,
      Math.min(timeoutMs ?? this.statementTimeoutMs, this.statementTimeoutMs),
    );
    try {
      const rows = await this.database.withStatementTimeout(
        bounded,
        () => this.database.query<T>(sqlText, sqlParams),
      );
      return { rows, timedOut: false };
    } catch (error) {
      if (this.isTimeoutError(error)) {
        return { rows: [], timedOut: true };
      }
      throw error;
    }
  }

  private isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { code?: unknown; message?: unknown };
    if (record.code === '57014') return true;
    return typeof record.message === 'string'
      && /statement timeout|canceling statement due to statement timeout/i.test(record.message);
  }

  private chunk<T>(items: readonly T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let offset = 0; offset < items.length; offset += size) {
      chunks.push(items.slice(offset, offset + size));
    }
    return chunks;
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

  private normalizeBigIntId(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return SessionCostRepository.BIGINT_ID_RE.test(trimmed) ? trimmed : null;
  }

  private nullableString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private iso(value: Date | string | null): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    const parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : String(value);
  }

  private parseNonNegativeInt(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const n = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n));
  }

  private parseJsonRecord(value: unknown): Readonly<Record<string, unknown>> | null {
    if (value === null || value === undefined) return null;
    let parsed: unknown = value;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed) as unknown;
      } catch {
        return null;
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  }

  private parseStringArray(value: unknown): readonly string[] | null {
    if (!Array.isArray(value)) return null;
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
    return out.length > 0 ? out : null;
  }

  private clampPositiveInt(value: number | undefined, fallback: number, minValue: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(minValue, Math.floor(value));
  }
}
