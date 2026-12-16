// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

// A retry must remove an invalid concurrent-build remnant before rebuilding it.
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;
const INDEX_NAME = 'idx_agent_transcript_messages_event_retention';

type Direction = 'up' | 'down';

/** Adds the event-time ordering index without blocking transcript inserts. */
export class AgentTranscriptEventRetentionIndex {
  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new AgentTranscriptEventRetentionIndex(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new AgentTranscriptEventRetentionIndex(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    const lock = "hashtext('agent_transcript_event_retention_index:' || 'agent_transcript_messages'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the agent_transcript_messages retention index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }

    try {
      const { rows: [existing] } = await this.client.query<{ qualified_name: string; valid: boolean }>(`
        SELECT format('%I.%I', namespace.nspname, index_class.relname) AS qualified_name,
               index_data.indisvalid AND index_data.indisready AND index_data.indislive AS valid
        FROM pg_index AS index_data
        JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
        JOIN pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
        WHERE index_data.indrelid = 'agent_transcript_messages'::regclass
          AND index_class.relname = $1
      `, [INDEX_NAME]);

      if (existing && (direction === 'down' || !existing.valid)) {
        await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ existing.qualified_name }`);
      }

      if (direction === 'up' && !existing?.valid) {
        await this.client.query(`
          CREATE INDEX CONCURRENTLY ${ INDEX_NAME }
          ON agent_transcript_messages ((COALESCE(event_at, ingested_at)), id)
        `);
      }
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }
}

export const up = AgentTranscriptEventRetentionIndex.up;
export const down = AgentTranscriptEventRetentionIndex.down;
