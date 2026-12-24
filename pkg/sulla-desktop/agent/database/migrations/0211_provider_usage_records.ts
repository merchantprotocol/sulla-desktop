// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PostgresConnection, type PostgresClient, type PostgresQueryResult } from '@sulla/foundation/postgres';
import type { Binding, Row } from '@sulla/foundation';
import type { PoolClient } from 'pg';

import { ProviderUsageBackfillSourceRepository } from '../../app/Repositories/ProviderUsageBackfillSourceRepository';
import { ProviderUsageRecordRepository } from '../../app/Repositories/ProviderUsageRecordRepository';
import { CodexCumulativeDelta } from '../../app/Services/ProviderUsage/CodexCumulativeDelta';
import { PricingCatalog } from '../../app/Services/ProviderUsage/PricingCatalog';
import { ProviderUsageLedgerBackfill } from '../../app/Services/ProviderUsage/ProviderUsageLedgerBackfill';
import { ProviderUsageRowFactory } from '../../app/Services/ProviderUsage/ProviderUsageRowFactory';
import { UsageRecordCodec } from '../../app/Services/ProviderUsage/UsageRecordCodec';
import { UsageTokenSplit } from '../../app/Services/ProviderUsage/UsageTokenSplit';
import { UsageTurnKey } from '../../app/Services/ProviderUsage/UsageTurnKey';

type MigrationClient = Pick<PoolClient, 'query'>;

/** Lets the ledger repositories run on the migration's own reserved client. */
class MigrationClientAdapter implements PostgresClient {
  constructor(private readonly client: MigrationClient) {}

  async query<T = Row>(text: string, values?: readonly Binding[]): Promise<PostgresQueryResult<T>> {
    const result = await this.client.query(text, values ? [...values] : undefined);
    return { rows: result.rows as unknown as T[], rowCount: result.rowCount };
  }
}

/**
 * Moves the provider usage ledger out of the settings JSON blobs (capped at 10,000
 * records per provider) into `provider_usage_records`, then imports history once:
 * the blobs as source='legacy_blob' and retained Codex/Claude transcript turns as
 * source='backfill'. Runs outside a transaction so each bounded batch commits on its
 * own; an advisory lock serializes concurrent starters and dedupe keys make re-runs
 * no-ops. The new table is created empty, so its indexes need no CONCURRENTLY.
 */
export class ProviderUsageRecordsMigration {
  private static readonly lockKey = 'migration:0211_provider_usage_records';

  static async up(client: MigrationClient): Promise<void> {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [ProviderUsageRecordsMigration.lockKey]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS provider_usage_records (
          id                    BIGSERIAL PRIMARY KEY,
          ts                    TIMESTAMPTZ NOT NULL,
          provider_id           TEXT NOT NULL,
          model                 TEXT,
          uncached_input_tokens BIGINT NOT NULL DEFAULT 0,
          cache_read_tokens     BIGINT NOT NULL DEFAULT 0,
          cache_write_tokens    BIGINT NOT NULL DEFAULT 0,
          output_tokens         BIGINT NOT NULL DEFAULT 0,
          cost_usd              NUMERIC,
          agent_id              TEXT,
          job_id                TEXT,
          task_index            INTEGER,
          thread_id             TEXT,
          cli_session_id        TEXT,
          transcript_message_id TEXT,
          source                TEXT NOT NULL CHECK (source IN ('live', 'backfill', 'legacy_blob')),
          dedupe_key            TEXT NOT NULL UNIQUE
        );
        CREATE INDEX IF NOT EXISTS idx_provider_usage_records_ts ON provider_usage_records (ts);
        CREATE INDEX IF NOT EXISTS idx_provider_usage_records_provider_ts ON provider_usage_records (provider_id, ts);
        CREATE INDEX IF NOT EXISTS idx_provider_usage_records_job_ts ON provider_usage_records (job_id, ts);
        CREATE INDEX IF NOT EXISTS idx_provider_usage_records_agent_ts ON provider_usage_records (agent_id, ts);
        COMMENT ON COLUMN provider_usage_records.uncached_input_tokens IS
          'Input tokens NOT served from cache, for every provider (Codex: input - cached; Claude: input).';
      `);
      // Bound each backfill statement; a slow batch fails the migration instead of hanging startup.
      await client.query(`SET statement_timeout = '120s'`);
      const report = await ProviderUsageRecordsMigration.backfill(client).run();
      console.log(`[DB] provider_usage_records backfill ${ JSON.stringify(report) }`);
    } finally {
      await client.query('RESET statement_timeout').catch(() => undefined);
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [ProviderUsageRecordsMigration.lockKey]);
    }
  }

  static async down(client: MigrationClient): Promise<void> {
    await client.query('DROP TABLE IF EXISTS provider_usage_records');
  }

  private static backfill(client: MigrationClient): ProviderUsageLedgerBackfill {
    const now = () => new Date();
    const connection = new PostgresConnection(new MigrationClientAdapter(client));
    const codec = new UsageRecordCodec(now);
    const turnKeys = new UsageTurnKey();
    const rows = new ProviderUsageRowFactory(new UsageTokenSplit(codec), new PricingCatalog(codec), codec, turnKeys, now);
    return new ProviderUsageLedgerBackfill(
      new ProviderUsageBackfillSourceRepository(connection),
      new ProviderUsageRecordRepository(connection),
      rows,
      codec,
      turnKeys,
      new CodexCumulativeDelta(),
      [
        { settingKey: 'claudeCodeUsage', providerId: 'claude-code' },
        { settingKey: 'codexUsage', providerId: 'codex' },
        { settingKey: 'opencodeUsage', providerId: 'opencode' },
        { settingKey: 'antigravityUsage', providerId: 'antigravity' },
        { settingKey: 'cursorUsage', providerId: 'cursor' },
      ],
      [
        { providerId: 'codex', eventType: 'turn.completed' },
        { providerId: 'claude-code', eventType: 'result' },
      ],
      now,
    );
  }
}

export const up = ProviderUsageRecordsMigration.up;
export const down = ProviderUsageRecordsMigration.down;
