// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

// A second starter waits for the first to finish building; CONCURRENTLY on a large table can take minutes.
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;

type Direction = 'up' | 'down';

interface ReaderIndex {
  name:       string;
  table:      string;
  definition: string;
}

/**
 * Indexes for reading conversation history from Postgres (recall, log search,
 * chat stall trace, Agents tab, resume) instead of from ~/sulla/logs files:
 * per-thread reads by event type in conversation order, recency reads by event
 * type, and substring search over message content in both stores. Built
 * CONCURRENTLY so transcript and chat writes are never blocked.
 */
export class ConversationHistoryReaderIndexes {
  private static readonly indexes: readonly ReaderIndex[] = [
    {
      name:       'idx_agent_transcript_thread_type_time',
      table:      'agent_transcript_messages',
      definition: 'ON agent_transcript_messages (thread_id, event_type, (COALESCE(event_at, ingested_at)), id)',
    },
    {
      name:       'idx_agent_transcript_type_time',
      table:      'agent_transcript_messages',
      definition: 'ON agent_transcript_messages (event_type, (COALESCE(event_at, ingested_at)), id)',
    },
    {
      name:       'idx_agent_transcript_message_content_trgm',
      table:      'agent_transcript_messages',
      definition: "ON agent_transcript_messages USING gin ((raw_event->>'content') gin_trgm_ops) WHERE event_type = 'message'",
    },
    {
      name:       'idx_conv_messages_content_trgm',
      table:      'conversation_messages',
      definition: 'ON conversation_messages USING gin (content gin_trgm_ops) WHERE deleted_at IS NULL',
    },
  ];

  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new ConversationHistoryReaderIndexes(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new ConversationHistoryReaderIndexes(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    const lock = "hashtext('conversation_history_reader_indexes:' || 'agent_transcript_messages'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the conversation history reader index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }

    try {
      if (direction === 'up') await this.client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      for (const index of ConversationHistoryReaderIndexes.indexes) await this.apply(index, direction);
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }

  private async apply(index: ReaderIndex, direction: Direction): Promise<void> {
    const { rows: [existing] } = await this.client.query<{ qualified_name: string; valid: boolean }>(`
      SELECT format('%I.%I', namespace.nspname, index_class.relname) AS qualified_name,
             index_data.indisvalid AND index_data.indisready AND index_data.indislive AS valid
      FROM pg_index AS index_data
      JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
      JOIN pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
      WHERE index_data.indrelid = $1::regclass
        AND index_class.relname = $2
    `, [index.table, index.name]);

    // A retry must remove an invalid concurrent-build remnant before rebuilding it.
    if (existing && (direction === 'down' || !existing.valid)) {
      await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ existing.qualified_name }`);
    }

    if (direction === 'up' && !existing?.valid) {
      await this.client.query(`CREATE INDEX CONCURRENTLY ${ index.name } ${ index.definition }`);
    }
  }
}

export const up = ConversationHistoryReaderIndexes.up;
export const down = ConversationHistoryReaderIndexes.down;
