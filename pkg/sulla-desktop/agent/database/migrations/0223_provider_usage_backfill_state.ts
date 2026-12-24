// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Saved progress of the one-time provider usage ledger import
 * (ProviderUsageLedgerBackfillService). One singleton row: the fixed retention
 * horizon chosen on the first run, whether the legacy settings blobs are imported,
 * the last transcript thread id whose batch committed (threads are walked in
 * ascending id order), and when the import finished. A restart resumes after the
 * cursor; ledger dedupe keys make any overlap a no-op.
 */
export class ProviderUsageBackfillStateMigration {
  static readonly up = `
    CREATE TABLE IF NOT EXISTS provider_usage_backfill_state (
      singleton_id     SMALLINT PRIMARY KEY CHECK (singleton_id = 1),
      horizon          TIMESTAMPTZ NOT NULL,
      legacy_done      BOOLEAN NOT NULL DEFAULT false,
      thread_cursor    TEXT,
      thread_batches   INTEGER NOT NULL DEFAULT 0,
      rows_inserted    BIGINT NOT NULL DEFAULT 0,
      started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at     TIMESTAMPTZ
    );
  `;

  static readonly down = `DROP TABLE IF EXISTS provider_usage_backfill_state;`;
}

export const up = ProviderUsageBackfillStateMigration.up;
export const down = ProviderUsageBackfillStateMigration.down;
