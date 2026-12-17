// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

// A second starter waits for the first to finish building; CONCURRENTLY on a large table can take minutes.
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;

type Direction = 'up' | 'down';

interface TelemetryIndex {
  name:       string;
  table:      string;
  definition: string;
}

/**
 * Partial B-tree indexes over `agent_transcript_messages` for telemetry
 * summary, timeline, and cost queries over `cli_event` usage/init and
 * tool-call rows, skipping TOASTed prompt rows. Built CONCURRENTLY so
 * transcript writes are never blocked.
 */
export class AgentTranscriptTelemetryIndexes {
  private static readonly indexes: readonly TelemetryIndex[] = [
    {
      name:       'idx_agent_transcript_cli_usage',
      table:      'agent_transcript_messages',
      definition: `ON agent_transcript_messages (thread_id, (COALESCE(event_at, ingested_at)), id)
        WHERE event_type = 'cli_event'
          AND (
            ((raw_event -> 'event') ->> 'type') IN ('result', 'turn.completed')
            OR (
              ((raw_event -> 'event') ->> 'type') = 'system'
              AND ((raw_event -> 'event') ->> 'subtype') = 'init'
            )
          )`,
    },
    {
      name:       'idx_agent_transcript_cli_tools',
      table:      'agent_transcript_messages',
      definition: `ON agent_transcript_messages (thread_id, (COALESCE(event_at, ingested_at)), id)
        WHERE event_type = 'cli_event'
          AND ((raw_event -> 'event') ->> 'type') IN ('assistant', 'user', 'item.started', 'item.completed')`,
    },
  ];

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new AgentTranscriptTelemetryIndexes(client).run('up');
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new AgentTranscriptTelemetryIndexes(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    const lock = "hashtext('agent_transcript_telemetry_indexes:' || 'agent_transcript_messages'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the agent_transcript_messages telemetry index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }

    try {
      for (const index of AgentTranscriptTelemetryIndexes.indexes) await this.apply(index, direction);
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }

  private async apply(index: TelemetryIndex, direction: Direction): Promise<void> {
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
      await this.client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ index.name } ${ index.definition }`);
    }
  }
}

export const up = AgentTranscriptTelemetryIndexes.up;
export const down = AgentTranscriptTelemetryIndexes.down;
