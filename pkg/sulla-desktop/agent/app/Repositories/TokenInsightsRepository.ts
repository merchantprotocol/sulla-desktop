// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DesktopPostgresConnection } from '../Database/DesktopPostgresConnection';
import type {
  EmptyTurnTokensSource,
  HistoryHorizonSource,
  ProviderEmptyTurnTokensRow,
  RetainedHistoryHorizon,
  WakeReasonTokensRow,
  WakeReasonTokensSource,
} from '../Services/ProviderUsage/TokenInsightsTypes';

const TOTAL = '(r.uncached_input_tokens + r.cache_read_tokens + r.cache_write_tokens + r.output_tokens)';

/**
 * Read-only aggregates that join the usage ledger (provider_usage_records, story A)
 * to stored per-turn facts (agent_turn_facts, story C) on turn_key.
 * The ledger side is bounded by the indexed ts range; the facts side is a key lookup.
 */
export class TokenInsightsRepository implements EmptyTurnTokensSource, WakeReasonTokensSource, HistoryHorizonSource {
  constructor(private readonly connection: DesktopPostgresConnection) {}

  async emptyTurnTokensByProvider(from: Date, to: Date): Promise<ProviderEmptyTurnTokensRow[]> {
    const rows = await this.connection.select<Record<string, string | number | null>>(
      `SELECT r.provider_id,
              COUNT(*) AS records,
              COUNT(f.turn_key) AS linked_records,
              COALESCE(SUM(${TOTAL}) FILTER (WHERE f.turn_key IS NOT NULL), 0) AS linked_tokens,
              COALESCE(SUM(${TOTAL}) FILTER (WHERE f.empty_turn IS TRUE), 0) AS empty_turn_tokens,
              COALESCE(SUM(r.uncached_input_tokens) FILTER (WHERE f.turn_key IS NOT NULL), 0) AS linked_uncached,
              COALESCE(SUM(r.uncached_input_tokens) FILTER (WHERE f.empty_turn IS TRUE), 0) AS empty_uncached
         FROM provider_usage_records r
         LEFT JOIN agent_turn_facts f ON f.turn_key = r.turn_key
        WHERE r.ts >= $1::timestamptz AND r.ts < $2::timestamptz
        GROUP BY r.provider_id`,
      [from.toISOString(), to.toISOString()],
    );
    return rows.map((row) => ({
      providerId: String(row.provider_id),
      records: this.num(row.records),
      linkedRecords: this.num(row.linked_records),
      linkedTokens: this.num(row.linked_tokens),
      emptyTurnTokens: this.num(row.empty_turn_tokens),
      linkedUncachedInputTokens: this.num(row.linked_uncached),
      emptyTurnUncachedInputTokens: this.num(row.empty_uncached),
    }));
  }

  async tokensByWakeReason(from: Date, to: Date): Promise<WakeReasonTokensRow[]> {
    const rows = await this.connection.select<Record<string, string | number | null>>(
      `SELECT COALESCE(f.wake_reason, 'other') AS wake_reason,
              COALESCE(SUM(${TOTAL}), 0) AS tokens,
              COALESCE(SUM(r.uncached_input_tokens), 0) AS uncached
         FROM provider_usage_records r
         JOIN agent_turn_facts f ON f.turn_key = r.turn_key
        WHERE r.ts >= $1::timestamptz AND r.ts < $2::timestamptz
        GROUP BY 1`,
      [from.toISOString(), to.toISOString()],
    );
    return rows.map((row) => ({
      wakeReason: String(row.wake_reason),
      tokens: this.num(row.tokens),
      uncachedInputTokens: this.num(row.uncached),
    }));
  }

  async horizon(): Promise<RetainedHistoryHorizon> {
    const [ledger] = await this.connection.select<{ earliest: string | Date | null }>(
      'SELECT MIN(ts) AS earliest FROM provider_usage_records',
    );
    const [linked] = await this.connection.select<{ earliest: string | Date | null }>(
      `SELECT r.ts AS earliest
         FROM provider_usage_records r
         JOIN agent_turn_facts f ON f.turn_key = r.turn_key
        ORDER BY r.ts ASC
        LIMIT 1`,
    );
    return { ledgerSince: this.iso(ledger?.earliest), turnFactsSince: this.iso(linked?.earliest) };
  }

  private num(value: unknown): number {
    const n = Number(value ?? 0);
    return Number.isFinite(n) ? n : 0;
  }

  private iso(value: string | Date | null | undefined): string | null {
    if (!value) return null;
    const time = value instanceof Date ? value : new Date(value);
    return Number.isFinite(time.getTime()) ? time.toISOString() : null;
  }
}
