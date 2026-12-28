// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

// A second starter waits for the first to finish building; CONCURRENTLY on a large table can take minutes.
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;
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
 */
export class ConversationBackendThreadLookupIndex {
  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new ConversationBackendThreadLookupIndex(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new ConversationBackendThreadLookupIndex(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    // Relation-scoped session lock so concurrent app starters cannot race to
    // build or drop the same index. This migration runs outside a transaction.
    const lock = "hashtext('conversation_backend_thread_lookup_index:' || 'conversation_history'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the conversation_history backend-thread lookup index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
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
        await this.client.query('ANALYZE conversation_history');
      }
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }
}

export const up = ConversationBackendThreadLookupIndex.up;
export const down = ConversationBackendThreadLookupIndex.down;
