// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';
import type {
  FrozenScopeRecord,
  FrozenSettingsThreadUsageRow,
  NormalizedOutcomeInventory,
  TelemetryCoverage,
  TelemetryPricingContext,
  TelemetryResult,
  TelemetryTreeNode,
} from '../../services/telemetry/TelemetryTypes';

/** Minimal database seam required by FrozenScopeRepository. */
export type FrozenScopeDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/** Atomic wall-clock + sequence watermarks captured at frozen-scope creation time. */
export interface CapturedScopeWatermarks {
  readonly throughIso: string;
  readonly throughTranscriptId: string;
  readonly throughChatSeq: string;
}

/** Input payload persisted into `telemetry_frozen_scopes`. */
export interface FrozenScopeInsertInput {
  readonly scopeName: string;
  readonly schemaVersion: number;
  readonly throughAt: string;
  readonly throughIso: string;
  readonly throughTranscriptId: string;
  readonly throughChatSeq: string;
  readonly seedIds: readonly string[];
  readonly resolvedThreadIds: readonly string[];
  readonly resolvedJobIds: readonly string[];
  readonly canonicalThreadMap: Readonly<Record<string, string>>;
  readonly treeNodes: readonly TelemetryTreeNode[];
  readonly pricingContext: TelemetryPricingContext;
  readonly outcomeInventory: NormalizedOutcomeInventory | null;
  readonly outcomeSourceHash: string | null;
  readonly frozenSettingsFallback: readonly FrozenSettingsThreadUsageRow[];
  readonly coverage: TelemetryCoverage;
  readonly manifestDigest: string;
}

/** Paginated list result returned by `FrozenScopeRepository.listScopes`. */
export interface FrozenScopeListQueryResult {
  readonly rows: readonly FrozenScopeRecord[];
  readonly totalCount: number;
}

/** Injectable repository contract consumed by FrozenScopeService. */
export interface FrozenScopeDataStore {
  captureLiveWatermarks(explicitThroughIso?: string | null, timeoutMs?: number): Promise<CapturedScopeWatermarks>;
  insertImmutable(record: FrozenScopeInsertInput, timeoutMs?: number): Promise<TelemetryResult<FrozenScopeRecord>>;
  findByName(scopeName: string, timeoutMs?: number): Promise<FrozenScopeRecord | null>;
  listScopes(limit: number, offset: number, timeoutMs?: number): Promise<FrozenScopeListQueryResult>;
}

interface RawFrozenScopeRow {
  scope_name: string;
  schema_version: number | string;
  created_at: Date | string;
  through_at: Date | string;
  through_iso: string;
  through_transcript_id: string | number;
  through_chat_seq: string | number;
  seed_ids: unknown;
  resolved_thread_ids: unknown;
  resolved_job_ids: unknown;
  canonical_thread_map: unknown;
  tree_nodes: unknown;
  pricing_context: unknown;
  outcome_inventory: unknown;
  outcome_source_hash: string | null;
  frozen_settings_fallback: unknown;
  coverage: unknown;
  manifest_digest: string;
  total_count?: number | string;
}

/**
 * Postgres repository for immutable named analysis scopes (`telemetry_frozen_scopes`).
 *
 * - Captures `(through_iso, through_transcript_id, through_chat_seq)` atomically
 *   in ONE single SQL statement (MF-5).
 * - Inserts immutably with plain `INSERT` (never `ON CONFLICT DO UPDATE` or
 *   `DO NOTHING`) and maps Postgres unique-violation `23505` to
 *   `SCOPE_ALREADY_EXISTS`.
 */
export class FrozenScopeRepository implements FrozenScopeDataStore {
  private static readonly DEFAULT_STATEMENT_TIMEOUT_MS = 5_000;
  private static readonly MIN_TIMEOUT_MS = 250;
  private static readonly ISO_8601_UTC_OR_OFFSET_RE =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

  constructor(
    private readonly database: FrozenScopeDatabase = postgresClient,
    private readonly statementTimeoutMs: number = FrozenScopeRepository.DEFAULT_STATEMENT_TIMEOUT_MS,
  ) {}

  /**
   * Atomically captures `(through_iso, through_transcript_id, through_chat_seq)`
   * in a single SQL round-trip before live scope resolution.
   */
  async captureLiveWatermarks(
    explicitThroughIso?: string | null,
    timeoutMs?: number,
  ): Promise<CapturedScopeWatermarks> {
    const trimmed = typeof explicitThroughIso === 'string' ? explicitThroughIso.trim() : '';

    if (trimmed.length === 0) {
      const rows = await this.exec<{
        through_iso: string;
        through_transcript_id: string | number | null;
        through_chat_seq: string | number | null;
      }>(`
        SELECT
          to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS through_iso,
          (SELECT COALESCE(MAX(id), 0)::text FROM agent_transcript_messages) AS through_transcript_id,
          (SELECT COALESCE(MAX(seq), 0)::text FROM conversation_messages) AS through_chat_seq
      `, [], timeoutMs);

      const row = rows[0];
      return {
        throughIso:          row?.through_iso ?? this.toMicrosecondUtcIso(new Date().toISOString()),
        throughTranscriptId: this.normalizeBigIntString(row?.through_transcript_id),
        throughChatSeq:      this.normalizeBigIntString(row?.through_chat_seq),
      };
    }

    const preservedThroughIso = this.toMicrosecondUtcIso(trimmed);
    const rows = await this.exec<{
      through_transcript_id: string | number | null;
      through_chat_seq: string | number | null;
    }>(`
      SELECT
        (
          SELECT COALESCE(MAX(id), 0)::text
          FROM agent_transcript_messages
          WHERE COALESCE(event_at, ingested_at) <= $1::timestamptz
        ) AS through_transcript_id,
        (
          SELECT COALESCE(MAX(seq), 0)::text
          FROM conversation_messages
          WHERE created_at <= $1::timestamptz
        ) AS through_chat_seq
    `, [preservedThroughIso], timeoutMs);

    const row = rows[0];
    return {
      throughIso:          preservedThroughIso,
      throughTranscriptId: this.normalizeBigIntString(row?.through_transcript_id),
      throughChatSeq:      this.normalizeBigIntString(row?.through_chat_seq),
    };
  }

  /**
   * Inserts a new immutable frozen scope row with plain `INSERT` (never upsert).
   * Maps Postgres unique violation (`23505`) to structured `SCOPE_ALREADY_EXISTS`.
   */
  async insertImmutable(
    record: FrozenScopeInsertInput,
    timeoutMs?: number,
  ): Promise<TelemetryResult<FrozenScopeRecord>> {
    try {
      const rows = await this.exec<RawFrozenScopeRow>(`
        INSERT INTO telemetry_frozen_scopes (
          scope_name,
          schema_version,
          through_at,
          through_iso,
          through_transcript_id,
          through_chat_seq,
          seed_ids,
          resolved_thread_ids,
          resolved_job_ids,
          canonical_thread_map,
          tree_nodes,
          pricing_context,
          outcome_inventory,
          outcome_source_hash,
          frozen_settings_fallback,
          coverage,
          manifest_digest
        )
        VALUES (
          $1,
          $2,
          $3::timestamptz,
          $4,
          $5::bigint,
          $6::bigint,
          $7::jsonb,
          $8::jsonb,
          $9::jsonb,
          $10::jsonb,
          $11::jsonb,
          $12::jsonb,
          $13::jsonb,
          $14,
          $15::jsonb,
          $16::jsonb,
          $17
        )
        RETURNING
          scope_name,
          schema_version,
          created_at,
          through_at,
          through_iso,
          through_transcript_id::text AS through_transcript_id,
          through_chat_seq::text AS through_chat_seq,
          seed_ids,
          resolved_thread_ids,
          resolved_job_ids,
          canonical_thread_map,
          tree_nodes,
          pricing_context,
          outcome_inventory,
          outcome_source_hash,
          frozen_settings_fallback,
          coverage,
          manifest_digest
      `, [
        record.scopeName,
        record.schemaVersion,
        record.throughAt,
        record.throughIso,
        record.throughTranscriptId,
        record.throughChatSeq,
        JSON.stringify(record.seedIds),
        JSON.stringify(record.resolvedThreadIds),
        JSON.stringify(record.resolvedJobIds),
        JSON.stringify(record.canonicalThreadMap),
        JSON.stringify(record.treeNodes),
        JSON.stringify(record.pricingContext),
        record.outcomeInventory !== null ? JSON.stringify(record.outcomeInventory) : null,
        record.outcomeSourceHash,
        JSON.stringify(record.frozenSettingsFallback),
        JSON.stringify(record.coverage),
        record.manifestDigest,
      ], timeoutMs);

      const inserted = rows[0];
      if (!inserted) {
        return {
          ok:    false,
          error: {
            code:    'INVALID_INPUT',
            message: 'Failed to persist frozen analysis scope.',
            field:   'scope',
          },
        };
      }
      return { ok: true, value: this.mapRow(inserted) };
    } catch (error) {
      if (this.isUniqueViolation(error)) {
        return {
          ok:    false,
          error: {
            code:    'SCOPE_ALREADY_EXISTS',
            message: 'A frozen scope with that name already exists and cannot be overwritten.',
            field:   'scope',
          },
        };
      }
      throw error;
    }
  }

  /** Reads a single immutable frozen scope by its primary key `scope_name`. */
  async findByName(scopeName: string, timeoutMs?: number): Promise<FrozenScopeRecord | null> {
    const trimmed = typeof scopeName === 'string' ? scopeName.trim() : '';
    if (trimmed.length === 0) return null;

    const rows = await this.exec<RawFrozenScopeRow>(`
      SELECT
        scope_name,
        schema_version,
        created_at,
        through_at,
        through_iso,
        through_transcript_id::text AS through_transcript_id,
        through_chat_seq::text AS through_chat_seq,
        seed_ids,
        resolved_thread_ids,
        resolved_job_ids,
        canonical_thread_map,
        tree_nodes,
        pricing_context,
        outcome_inventory,
        outcome_source_hash,
        frozen_settings_fallback,
        coverage,
        manifest_digest
      FROM telemetry_frozen_scopes
      WHERE scope_name = $1
      LIMIT 1
    `, [trimmed], timeoutMs);

    const row = rows[0];
    return row ? this.mapRow(row) : null;
  }

  /** Lists immutable frozen scopes ordered by `created_at DESC, scope_name ASC`. */
  async listScopes(
    limit: number,
    offset: number,
    timeoutMs?: number,
  ): Promise<FrozenScopeListQueryResult> {
    const safeLimit = Math.max(1, Math.floor(limit));
    const safeOffset = Math.max(0, Math.floor(offset));

    const rows = await this.exec<RawFrozenScopeRow>(`
      SELECT
        scope_name,
        schema_version,
        created_at,
        through_at,
        through_iso,
        through_transcript_id::text AS through_transcript_id,
        through_chat_seq::text AS through_chat_seq,
        seed_ids,
        resolved_thread_ids,
        resolved_job_ids,
        canonical_thread_map,
        tree_nodes,
        pricing_context,
        outcome_inventory,
        outcome_source_hash,
        frozen_settings_fallback,
        coverage,
        manifest_digest,
        COUNT(*) OVER()::int AS total_count
      FROM telemetry_frozen_scopes
      ORDER BY created_at DESC, scope_name ASC
      LIMIT $1::int OFFSET $2::int
    `, [safeLimit, safeOffset], timeoutMs);

    let totalCount = rows.length > 0 ? Number(rows[0].total_count ?? rows.length) : 0;
    if (rows.length === 0 && safeOffset > 0) {
      const countRows = await this.exec<{ total_count: number | string }>(
        'SELECT COUNT(*)::int AS total_count FROM telemetry_frozen_scopes',
        [],
        timeoutMs,
      );
      totalCount = Number(countRows[0]?.total_count ?? 0);
    }

    return {
      rows:       rows.map(row => this.mapRow(row)),
      totalCount: Number.isFinite(totalCount) ? Math.max(0, Math.floor(totalCount)) : 0,
    };
  }

  private exec<T>(sqlText: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
    const bounded = Math.max(
      FrozenScopeRepository.MIN_TIMEOUT_MS,
      Math.min(timeoutMs ?? this.statementTimeoutMs, this.statementTimeoutMs),
    );
    return this.database.withStatementTimeout(bounded, () => this.database.query<T>(sqlText, params));
  }

  private isUniqueViolation(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    return (error as { code?: unknown }).code === '23505';
  }

  private mapRow(row: RawFrozenScopeRow): FrozenScopeRecord {
    return {
      scopeName:              row.scope_name,
      schemaVersion:          Number(row.schema_version ?? 1),
      createdAt:              this.formatTimestamp(row.created_at),
      throughAt:              this.formatTimestamp(row.through_at),
      throughIso:             row.through_iso,
      throughTranscriptId:    this.normalizeBigIntString(row.through_transcript_id),
      throughChatSeq:         this.normalizeBigIntString(row.through_chat_seq),
      seedIds:                this.parseStringArray(row.seed_ids),
      resolvedThreadIds:      this.parseStringArray(row.resolved_thread_ids),
      resolvedJobIds:         this.parseStringArray(row.resolved_job_ids),
      canonicalThreadMap:     this.parseStringMap(row.canonical_thread_map),
      treeNodes:              this.parseJson<TelemetryTreeNode[]>(row.tree_nodes, []),
      pricingContext:         this.parseJson<TelemetryPricingContext>(row.pricing_context, {
        version:       '',
        hash:          '',
        rules:         [],
        referenceTime: row.through_iso,
      }),
      outcomeInventory:       this.parseNullableJson<NormalizedOutcomeInventory>(row.outcome_inventory),
      outcomeSourceHash:      row.outcome_source_hash ?? null,
      frozenSettingsFallback: this.parseJson<FrozenSettingsThreadUsageRow[]>(row.frozen_settings_fallback, []),
      coverage:               this.parseCoverage(row.coverage),
      manifestDigest:         row.manifest_digest,
    };
  }

  private toMicrosecondUtcIso(raw: string): string {
    const match = FrozenScopeRepository.ISO_8601_UTC_OR_OFFSET_RE.exec(raw.trim());
    if (!match) {
      const parsed = Date.parse(raw);
      return Number.isFinite(parsed) ? this.toMicrosecondUtcIso(new Date(parsed).toISOString()) : raw;
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const rawFrac = match[7] ?? '';
    const tz = match[8];

    let utcWholeSecondMs = Date.UTC(year, month - 1, day, hour, minute, second);
    if (tz !== 'Z') {
      const sign = tz[0] === '+' ? 1 : -1;
      const tzHour = Number(tz.slice(1, 3));
      const tzMinute = Number(tz.slice(4, 6));
      utcWholeSecondMs -= sign * ((tzHour * 60) + tzMinute) * 60_000;
    }

    const prefix = new Date(utcWholeSecondMs).toISOString().slice(0, 19);
    const micros = rawFrac.slice(0, 6).padEnd(6, '0');
    return `${ prefix }.${ micros }Z`;
  }

  private normalizeBigIntString(value: string | number | null | undefined): string {
    if (value === null || value === undefined) return '0';
    const text = String(value).trim();
    return /^\d+$/.test(text) ? text : '0';
  }

  private formatTimestamp(value: Date | string): string {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
    const text = String(value);
    if (FrozenScopeRepository.ISO_8601_UTC_OR_OFFSET_RE.test(text.trim())) {
      return text.trim();
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : text;
  }

  private parseJson<T>(raw: unknown, fallback: T): T {
    if (raw === null || raw === undefined) return fallback;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    }
    return raw as T;
  }

  private parseNullableJson<T>(raw: unknown): T | null {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    }
    return raw as T;
  }

  private parseStringArray(raw: unknown): string[] {
    const parsed = this.parseJson<unknown>(raw, []);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  }

  private parseStringMap(raw: unknown): Record<string, string> {
    const parsed = this.parseJson<unknown>(raw, {});
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') {
        out[key] = value;
      }
    }
    return out;
  }

  private parseCoverage(raw: unknown): TelemetryCoverage {
    const parsed = this.parseJson<Partial<TelemetryCoverage>>(raw, {});
    return {
      complete:        parsed.complete !== false,
      truncated:       parsed.truncated === true,
      capsHit:         Array.isArray(parsed.capsHit) ? parsed.capsHit.filter((v): v is string => typeof v === 'string') : [],
      scannedRows:     typeof parsed.scannedRows === 'number' && Number.isFinite(parsed.scannedRows) ? parsed.scannedRows : 0,
      threadCount:     typeof parsed.threadCount === 'number' && Number.isFinite(parsed.threadCount) ? parsed.threadCount : 0,
      threadCap:       typeof parsed.threadCap === 'number' && Number.isFinite(parsed.threadCap) ? parsed.threadCap : 500,
      depthCap:        typeof parsed.depthCap === 'number' && Number.isFinite(parsed.depthCap) ? parsed.depthCap : 8,
      rowCap:          typeof parsed.rowCap === 'number' && Number.isFinite(parsed.rowCap) ? parsed.rowCap : 2_000,
      timedOutSources: Array.isArray(parsed.timedOutSources) ? parsed.timedOutSources.filter((v): v is string => typeof v === 'string') : [],
      fallbackThreads: Array.isArray(parsed.fallbackThreads) ? parsed.fallbackThreads.filter((v): v is string => typeof v === 'string') : [],
      notes:           Array.isArray(parsed.notes) ? parsed.notes.filter((v): v is string => typeof v === 'string') : [],
    };
  }
}
