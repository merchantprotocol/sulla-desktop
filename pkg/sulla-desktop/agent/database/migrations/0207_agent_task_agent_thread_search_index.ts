// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

const LOCK_WAIT_MS = 15 * 60_000;
const LOCK_POLL_MS = 250;
const INDEX_NAME = 'idx_agent_job_tasks_agent_thread_job';
const INDEX_DEFINITION = `ON agent_job_tasks (agent_id, thread_id, job_id DESC)
  WHERE agent_id IS NOT NULL AND thread_id IS NOT NULL`;

type Direction = 'up' | 'down';

/** Supports agent/thread membership probes for legacy/null-agent transcript rows. */
export class AgentTaskAgentThreadSearchIndex {
  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new AgentTaskAgentThreadSearchIndex(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new AgentTaskAgentThreadSearchIndex(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    const lock = "hashtext('agent_task_agent_thread_search_index:' || 'agent_job_tasks'::regclass::oid::text)";
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ lock }::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the agent task-thread search index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }

    try {
      await this.apply(direction);
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${ lock }::bigint)`);
    }
  }

  private async apply(direction: Direction): Promise<void> {
    const { rows: [existing] } = await this.client.query<{ qualified_name: string; valid: boolean }>(`
      SELECT format('%I.%I', namespace.nspname, index_class.relname) AS qualified_name,
             index_data.indisvalid AND index_data.indisready AND index_data.indislive AS valid
      FROM pg_index AS index_data
      JOIN pg_class AS index_class ON index_class.oid = index_data.indexrelid
      JOIN pg_namespace AS namespace ON namespace.oid = index_class.relnamespace
      WHERE index_data.indrelid = 'agent_job_tasks'::regclass
        AND index_class.relname = $1
    `, [INDEX_NAME]);

    if (existing && (direction === 'down' || !existing.valid)) {
      await this.client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${ existing.qualified_name }`);
    }

    if (direction === 'up' && !existing?.valid) {
      await this.client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ INDEX_NAME } ${ INDEX_DEFINITION }`);
    }
  }
}

export const up = AgentTaskAgentThreadSearchIndex.up;
export const down = AgentTaskAgentThreadSearchIndex.down;
