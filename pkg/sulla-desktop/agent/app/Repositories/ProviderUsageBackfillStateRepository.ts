// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Connection } from '@sulla/foundation';

/** Saved progress of the one-time provider usage ledger import (migration 0223). */
export interface ProviderUsageBackfillState {
  horizon: Date;
  legacyDone: boolean;
  /** Last transcript thread id whose batch committed; null before the first batch. */
  threadCursor: string | null;
  threadBatches: number;
  rowsInserted: number;
  completed: boolean;
}

type StateRow = {
  horizon: string | Date;
  legacy_done: boolean;
  thread_cursor: string | null;
  thread_batches: string | number;
  rows_inserted: string | number;
  completed: boolean;
};

/**
 * The singleton `provider_usage_backfill_state` row. The horizon is fixed on the
 * first run so a resumed import keeps the same window; the thread cursor only moves
 * forward, so a stale writer can never rewind progress.
 */
export class ProviderUsageBackfillStateRepository {
  constructor(private readonly connection: Connection) {}

  /** The saved state, created with `horizon` on first call (later calls keep the first horizon). */
  async ensure(horizon: Date): Promise<ProviderUsageBackfillState> {
    await this.connection.run(
      `INSERT INTO provider_usage_backfill_state (singleton_id, horizon)
       VALUES (1, $1::timestamptz)
       ON CONFLICT (singleton_id) DO NOTHING`,
      [horizon.toISOString()],
    );
    const row = await this.connection.first<StateRow>(
      `SELECT horizon, legacy_done, thread_cursor, thread_batches::text AS thread_batches,
              rows_inserted::text AS rows_inserted, completed_at IS NOT NULL AS completed
         FROM provider_usage_backfill_state
        WHERE singleton_id = 1`,
    );
    if (!row) throw new Error('provider_usage_backfill_state row is missing');
    return {
      horizon: new Date(row.horizon),
      legacyDone: Boolean(row.legacy_done),
      threadCursor: row.thread_cursor,
      threadBatches: Number(row.thread_batches),
      rowsInserted: Number(row.rows_inserted),
      completed: Boolean(row.completed),
    };
  }

  async markLegacyDone(rowsInserted: number): Promise<void> {
    await this.connection.run(
      `UPDATE provider_usage_backfill_state
          SET legacy_done = true,
              rows_inserted = rows_inserted + CASE WHEN legacy_done THEN 0 ELSE $1::bigint END,
              updated_at = now()
        WHERE singleton_id = 1`,
      [rowsInserted],
    );
  }

  /** Records a committed thread batch ending at `threadCursor`; never moves the cursor back. */
  async advance(threadCursor: string, rowsInserted: number): Promise<void> {
    await this.connection.run(
      `UPDATE provider_usage_backfill_state
          SET thread_cursor = CASE
                WHEN thread_cursor IS NULL OR thread_cursor < $1 THEN $1
                ELSE thread_cursor
              END,
              thread_batches = thread_batches + 1,
              rows_inserted = rows_inserted + $2::bigint,
              updated_at = now()
        WHERE singleton_id = 1`,
      [threadCursor, rowsInserted],
    );
  }

  async markCompleted(): Promise<void> {
    await this.connection.run(
      `UPDATE provider_usage_backfill_state
          SET completed_at = COALESCE(completed_at, now()), updated_at = now()
        WHERE singleton_id = 1`,
    );
  }
}
