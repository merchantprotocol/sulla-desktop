// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Moves the provider usage ledger out of the settings JSON blobs (capped at 10,000
 * records per provider) into `provider_usage_records`. DDL only: the one-time history
 * import (legacy blobs and retained transcript turns) runs after startup in
 * ProviderUsageLedgerBackfillService, resumable from `provider_usage_backfill_state`
 * (migration 0214), so a slow import can never block or fail the migration chain.
 * The new table is created empty, so its indexes need no CONCURRENTLY.
 */
export class ProviderUsageRecordsMigration {
  static readonly up = `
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
  `;

  static readonly down = `DROP TABLE IF EXISTS provider_usage_records;`;
}

export const up = ProviderUsageRecordsMigration.up;
export const down = ProviderUsageRecordsMigration.down;
