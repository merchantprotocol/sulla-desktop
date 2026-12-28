// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';
import { MigrationDeferred } from './MigrationDeferred';

const INDEX_NAME = 'idx_conv_history_backend_thread_any';

type Direction = 'up' | 'down';

/**
 * Backend-thread lookups that are not limited to chat rows.
 *
 * 0188 indexes thread_state.thread.backendThreadId only `WHERE type = 'chat'`.
 * The telemetry scope, session telemetry and tool-call search alias lookups
 * match the backend thread on every conversation_history row (no type filter),
 * so the planner could not use the partial index and seq-scanned the table on
 * every lookup. This adds the same expression without a predicate; queries and
 * their results are unchanged. It is deliberately not partial: Postgres keeps
 * expression statistics only for non-partial indexes, and without them the
 * planner misestimates the match count and still seq-scans the outer join.
 * Built CONCURRENTLY so conversation_history writes are never blocked.
 *
 * The index only speeds lookups up, so a start that finds another starter
 * holding the build lock defers (MigrationDeferred, no ledger row; see 0211)
 * instead of waiting minutes for that build to finish, and retries next start.
 */
export class ConversationBackendThreadLookupIndex {
  static up(client: Pick<PoolClient, 'query'>): Promise<MigrationDeferred | undefined> {
    return new ConversationBackendThreadLookupIndex(client).run('up');
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    const deferred = await new ConversationBackendThreadLookupIndex(client).run('down');
    if (deferred) throw new Error(`Could not drop the conversation_history backend-thread lookup index: ${ deferred.reason }`);
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<MigrationDeferred | undefined> {
    // Relation-scoped session lock so concurrent app starters cannot race to
    // build or drop the same index. This migration runs outside a transaction.
    const lock = "hashtext('conversation_backend_thread_lookup_index:' || 'conversation_history'::regclass::oid::text)";
    const { rows: [result] } = await this.client.query<{ locked: boolean }>(
      `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
    );
    if (!result.locked) {
      const reason = 'another start holds the backend-thread lookup index lock (it is building or dropping the index)';
      console.warn(`[Migration 0227] conversation_history backend-thread lookup index deferred to the next start: ${ reason }. Lookups keep working without it.`);
      return new MigrationDeferred(reason);
    }

    try {
      const { rows: [existing] } = await this.client.query<{ qualified_name: string; valid: boolean }>(`
        SELECT format('%I.%I', namespace.nspname, index_class.relname) AS qualified_name,
               index_data.indisvalid AND index_data.indisready AND index_data.indislive AS valid
        FROM pg_index AS index_data
        JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
        JOIN pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
        WHERE index_data.indrelid = 'conversation_history'::regclass
          AND index_class.relname = $1
      `, [INDEX_NAME]);

      // A retry must remove an invalid concurrent-build remnant before rebuilding it.
      if (existing && (direction === 'down' || !existing.valid)) {
        await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ existing.qualified_name }`);
      }

      if (direction === 'up' && !existing?.valid) {
        await this.client.query(`
          CREATE INDEX CONCURRENTLY ${ INDEX_NAME }
          ON conversation_history ((thread_state->'thread'->>'backendThreadId'))
        `);
        // Collect the new expression statistics now instead of waiting for autovacuum.
        // Table-wide on purpose: ANALYZE with a column list skips index expression
        // columns (analyze.c only examines them when no column list is given), so
        // `ANALYZE conversation_history (thread_state)` would not gather the stats
        // this index exists for. ANALYZE samples a bounded number of rows, so its
        // cost does not grow with the table, and it runs only on the start that
        // built the index.
        await this.client.query('ANALYZE conversation_history');
      }
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }

    return undefined;
  }
}

export const up = ConversationBackendThreadLookupIndex.up;
export const down = ConversationBackendThreadLookupIndex.down;
