// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

// A second starter waits for the first to finish building; CONCURRENTLY on a large table can take minutes.
const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;

type Direction = 'up' | 'down';

interface ScopedSearchIndex {
  name:       string;
  table:      string;
  definition: string;
}

/**
 * Partial B-tree indexes for scoped transcript search (`jobId` and `agent`
 * filters) and agent-scoped task-thread lookups. Built CONCURRENTLY so live
 * transcript and job writes are never blocked.
 */
export class AgentTranscriptScopedSearchIndexes {
  private static readonly indexes: readonly ScopedSearchIndex[] = [
    {
      name:       'idx_agent_transcript_job_type_time',
      table:      'agent_transcript_messages',
      definition: 'ON agent_transcript_messages (job_id, event_type, (COALESCE(event_at, ingested_at)), id) WHERE job_id IS NOT NULL',
    },
    {
      name:       'idx_agent_transcript_agent_type_time',
      table:      'agent_transcript_messages',
      definition: 'ON agent_transcript_messages (agent_id, event_type, (COALESCE(event_at, ingested_at)), id) WHERE agent_id IS NOT NULL',
    },
    {
      name:       'idx_agent_job_tasks_agent_job',
      table:      'agent_job_tasks',
      definition: 'ON agent_job_tasks (agent_id, job_id DESC) INCLUDE (thread_id) WHERE agent_id IS NOT NULL AND thread_id IS NOT NULL',
    },
  ];

  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new AgentTranscriptScopedSearchIndexes(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new AgentTranscriptScopedSearchIndexes(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    const lock = "hashtext('agent_transcript_scoped_search_indexes:' || 'agent_transcript_messages'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the agent transcript scoped search index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }

    try {
      for (const index of AgentTranscriptScopedSearchIndexes.indexes) await this.apply(index, direction);
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }

  private async apply(index: ScopedSearchIndex, direction: Direction): Promise<void> {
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

export const up = AgentTranscriptScopedSearchIndexes.up;
export const down = AgentTranscriptScopedSearchIndexes.down;
