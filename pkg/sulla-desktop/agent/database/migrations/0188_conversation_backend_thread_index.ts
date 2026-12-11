// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

// A second starter waits for the first to finish building; CONCURRENTLY on a large table can take minutes.
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;
const INDEX_NAME = 'idx_conv_history_backend_thread_id';

type Direction = 'up' | 'down';

/** Build the backend-thread index without blocking conversation_history writes. */
export class ConversationBackendThreadIndex {
  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new ConversationBackendThreadIndex(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new ConversationBackendThreadIndex(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    // Use a relation-scoped session lock so concurrent app starters cannot race
    // to build or drop the same index. This migration runs outside a transaction.
    const lock = "hashtext('conversation_backend_thread_index:' || 'conversation_history'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the conversation_history backend-thread index migration lock');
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

      if (existing && (direction === 'down' || !existing.valid)) {
        await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ existing.qualified_name }`);
      }

      if (direction === 'up' && !existing?.valid) {
        // Keep the predicate broad enough to include soft-deleted chats: one
        // existing OR lookup intentionally does not filter deleted_at. The
        // active-chat lookups still imply this predicate and use the same index.
        await this.client.query(`
          CREATE INDEX CONCURRENTLY ${ INDEX_NAME }
          ON conversation_history ((thread_state->'thread'->>'backendThreadId'))
          WHERE type = 'chat'
        `);
      }
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }
}

export const up = ConversationBackendThreadIndex.up;
export const down = ConversationBackendThreadIndex.down;
