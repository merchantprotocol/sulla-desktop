// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Binding, Connection } from '@sulla/foundation';

import type {
  AgentTokenTotals,
  DailyProviderTokenTotals,
  ProviderModelTokenTotals,
  ProviderTokenTotals,
  ProviderUsageRow,
  TokenTotals,
} from '../Services/ProviderUsage/ProviderUsageTypes';

// A type alias (not an interface) so it satisfies the query helper's index-signature Row constraint.
type TotalsRow = {
  uncached: string | number | null;
  cache_read: string | number | null;
  cache_write: string | number | null;
  output: string | number | null;
  cost: string | number | null;
  records: string | number | null;
};

/**
 * The provider usage ledger (`provider_usage_records`): the single source of truth for
 * token counts shown by `sulla models/usage`. Rows carry the T3 columns (uncached input,
 * cache read, cache write, output) and dedupe on `dedupe_key` (the per-turn key).
 * All reads are indexed SQL aggregates; rows are never loaded into JS for a summary.
 */
export class ProviderUsageRecordRepository {
  static readonly table = 'provider_usage_records';
  private static readonly columns = [
    'ts', 'provider_id', 'model', 'uncached_input_tokens', 'cache_read_tokens', 'cache_write_tokens',
    'output_tokens', 'cost_usd', 'agent_id', 'job_id', 'task_index', 'thread_id', 'cli_session_id',
    'transcript_message_id', 'source', 'dedupe_key',
  ] as const;

  private static readonly maxBatchRows = 250;
  private static readonly totalsSelect = `
    COALESCE(SUM(uncached_input_tokens), 0)::text AS uncached,
    COALESCE(SUM(cache_read_tokens), 0)::text AS cache_read,
    COALESCE(SUM(cache_write_tokens), 0)::text AS cache_write,
    COALESCE(SUM(output_tokens), 0)::text AS output,
    COALESCE(SUM(cost_usd), 0)::text AS cost,
    COUNT(*)::text AS records`;

  constructor(private readonly connection: Connection) {}

  /** Inserts one row. Returns false when a row with the same dedupe key already exists. */
  async insert(record: ProviderUsageRow): Promise<boolean> {
    return (await this.insertMany([record])) === 1;
  }

  /** Inserts rows in bounded multi-row statements; duplicates are skipped. Returns rows inserted. */
  async insertMany(records: readonly ProviderUsageRow[]): Promise<number> {
    const width = ProviderUsageRecordRepository.columns.length;
    let inserted = 0;
    for (let start = 0; start < records.length; start += ProviderUsageRecordRepository.maxBatchRows) {
      const batch = records.slice(start, start + ProviderUsageRecordRepository.maxBatchRows);
      const bindings: Binding[] = [];
      const values = batch.map((record, row) => {
        bindings.push(...this.bindings(record));
        const placeholders = Array.from({ length: width }, (_, column) => `$${ row * width + column + 1 }`);
        return `(${ placeholders.join(', ') })`;
      });
      const rows = await this.connection.select<{ id: string }>(
        `INSERT INTO provider_usage_records (${ ProviderUsageRecordRepository.columns.join(', ') })
         VALUES ${ values.join(', ') }
         ON CONFLICT (dedupe_key) DO NOTHING
         RETURNING id::text AS id`,
        bindings,
      );
      inserted += rows.length;
    }
    return inserted;
  }

  async aggregateByProvider(from: Date, to: Date): Promise<ProviderTokenTotals[]> {
    const rows = await this.connection.select<TotalsRow & { provider_id: string }>(
      `SELECT provider_id, ${ ProviderUsageRecordRepository.totalsSelect }
         FROM provider_usage_records
        WHERE ts >= $1 AND ts < $2
        GROUP BY provider_id
        ORDER BY provider_id`,
      [from.toISOString(), to.toISOString()],
    );
    return rows.map(row => ({ providerId: row.provider_id, ...this.totals(row) }));
  }

  async aggregateByProviderModel(from: Date, to: Date): Promise<ProviderModelTokenTotals[]> {
    const rows = await this.connection.select<TotalsRow & { provider_id: string; model: string | null }>(
      `SELECT provider_id, model, ${ ProviderUsageRecordRepository.totalsSelect }
         FROM provider_usage_records
        WHERE ts >= $1 AND ts < $2
        GROUP BY provider_id, model
        ORDER BY provider_id, model`,
      [from.toISOString(), to.toISOString()],
    );
    return rows.map(row => ({ providerId: row.provider_id, model: row.model, ...this.totals(row) }));
  }

  /** Daily buckets per provider and model, with the calendar day taken in `timeZone`. */
  async aggregateByDay(
    from: Date,
    to: Date,
    timeZone: 'America/Los_Angeles' | string = 'America/Los_Angeles',
  ): Promise<DailyProviderTokenTotals[]> {
    const rows = await this.connection.select<TotalsRow & { day: string; provider_id: string; model: string | null }>(
      `SELECT to_char(ts AT TIME ZONE $3, 'YYYY-MM-DD') AS day, provider_id, model,
              ${ ProviderUsageRecordRepository.totalsSelect }
         FROM provider_usage_records
        WHERE ts >= $1 AND ts < $2
        GROUP BY 1, provider_id, model
        ORDER BY 1, provider_id, model`,
      [from.toISOString(), to.toISOString(), timeZone],
    );
    return rows.map(row => ({ date: row.day, providerId: row.provider_id, model: row.model, ...this.totals(row) }));
  }

  /** Top agent/job/thread groups by total tokens. agentId/jobId are null for top-level chat. */
  async aggregateByAgent(from: Date, to: Date, limit = 50): Promise<AgentTokenTotals[]> {
    const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 50;
    const rows = await this.connection.select<TotalsRow & {
      agent_id: string | null; job_id: string | null; thread_id: string | null; provider_id: string;
    }>(
      `SELECT agent_id, job_id, thread_id, provider_id, ${ ProviderUsageRecordRepository.totalsSelect }
         FROM provider_usage_records
        WHERE ts >= $1 AND ts < $2
        GROUP BY agent_id, job_id, thread_id, provider_id
        ORDER BY SUM(uncached_input_tokens + cache_read_tokens + cache_write_tokens + output_tokens) DESC,
                 provider_id, agent_id NULLS LAST, job_id NULLS LAST, thread_id NULLS LAST
        LIMIT $3`,
      [from.toISOString(), to.toISOString(), safeLimit],
    );
    return rows.map(row => ({
      agentId: row.agent_id,
      jobId: row.job_id,
      threadId: row.thread_id,
      providerId: row.provider_id,
      ...this.totals(row),
    }));
  }

  private bindings(record: ProviderUsageRow): Binding[] {
    return [
      record.ts.toISOString(),
      record.providerId,
      record.model,
      record.uncachedInputTokens,
      record.cacheReadTokens,
      record.cacheWriteTokens,
      record.outputTokens,
      record.costUsd,
      record.agentId,
      record.jobId,
      record.taskIndex,
      record.threadId,
      record.cliSessionId,
      record.transcriptMessageId,
      record.source,
      record.dedupeKey,
    ];
  }

  private totals(row: TotalsRow): TokenTotals {
    const uncachedInputTokens = this.number(row.uncached);
    const cacheReadTokens = this.number(row.cache_read);
    const cacheWriteTokens = this.number(row.cache_write);
    const outputTokens = this.number(row.output);
    return {
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens: uncachedInputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
      estimatedCostUsd: this.number(row.cost),
      records: this.number(row.records),
    };
  }

  private number(value: string | number | null): number {
    const number = typeof value === 'number' ? value : Number(value ?? 0);
    return Number.isFinite(number) ? number : 0;
  }
}
