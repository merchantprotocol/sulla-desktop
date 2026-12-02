// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { setTimeout as delay } from 'node:timers/promises';
import type { PoolClient } from 'pg';

const LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 250;

// Keep JSON keys as text or index only the static cohort. Old installations
// need not have numeric createdAt values for a build to succeed.
const indexes = {
  idx_human_decisions_rank_updated: "((status IN ('pending', 'deferred')) DESC, updated_at DESC)",
  idx_human_decisions_conversation: "((record->>'conversationId'))",
  idx_human_decisions_related: "USING gin ((COALESCE(record->'relatedConversationIds','[]'::jsonb)))",
  idx_human_decisions_blocker_task: `((record#>>'{payload,blockerJobId}'), (record#>>'{payload,blockerTaskIndex}'))
    WHERE record->>'kind'='question' AND record#>>'{payload,blockerDecision}'='true'`,
  idx_human_decisions_open_routed: `(id)
    WHERE record->>'kind'='question' AND record#>>'{route,authority}'='any'
      AND status IN ('pending','deferred') AND COALESCE(record->>'attention','active')='active'`,
  idx_human_decisions_routed_recovery: `(id)
    WHERE record->>'kind'='question' AND status='answered'
      AND record->>'answerDelivery' IS NULL AND record ? 'route'`,
  idx_human_decisions_expiry_candidates: `(session_id)
    WHERE status IN ('pending','deferred')
      AND NOT (record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox')`,
  idx_human_decisions_card_backfill: `(id)
    WHERE record#>'{payload,publishBatch}' IS NULL AND status NOT IN ('answered','approved','denied')
      AND COALESCE(record->>'attention','') NOT IN ('dismissed','answered')
      AND ((record->>'kind'='question' AND (record->>'attention'='active' OR status IN ('pending','deferred')))
        OR (record->>'kind'='approval' AND status IN ('pending','deferred')))`,
} as const;

type Direction = 'up' | 'down';

/** Each DDL statement needs its own transaction; the session lock serializes retries. */
export class DecisionReadIndexes {
  static up(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new DecisionReadIndexes(client).run('up');
  }

  static down(client: Pick<PoolClient, 'query'>): Promise<void> {
    return new DecisionReadIndexes(client).run('down');
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async run(direction: Direction): Promise<void> {
    // Lock this relation (OID text hashed to an integer), not unrelated schemas' test tables.
    const lock = "hashtext('human_decisions:' || 'human_decisions'::regclass::oid::text)";
    // A blocking lock SELECT could hold a snapshot the concurrent builder waits for.
    const deadline = performance.now() + LOCK_WAIT_MS;
    for (;;) {
      const { rows: [result] } = await this.client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${lock}::bigint) AS locked`,
      );
      if (result.locked) break;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error('Timed out waiting for the human_decisions index migration lock');
      await delay(Math.min(LOCK_POLL_MS, remaining));
    }
    try {
      for (const [name, definition] of Object.entries(indexes)) {
        const { rows: [existing] } = await this.client.query<{ qualified_name: string; valid: boolean }>(`
          SELECT format('%I.%I', namespace.nspname, idx.relname) AS qualified_name,
                 i.indisvalid AND i.indisready AND i.indislive AS valid
          FROM pg_index i
          JOIN pg_class idx ON idx.oid = i.indexrelid
          JOIN pg_namespace namespace ON namespace.oid = idx.relnamespace
          WHERE i.indrelid = 'human_decisions'::regclass AND idx.relname = $1`, [name]);

        // IF NOT EXISTS alone would silently accept an invalid index left by an interrupted build.
        if (existing && (direction === 'down' || !existing.valid)) {
          await this.client.query(`DROP INDEX CONCURRENTLY ${ existing.qualified_name }`);
        }
        if (direction === 'up' && !existing?.valid) {
          await this.client.query(`CREATE INDEX CONCURRENTLY ${ name } ON human_decisions ${ definition }`);
        }
      }
    } finally {
      await this.client.query(`SELECT pg_catalog.pg_advisory_unlock(${lock}::bigint)`);
    }
  }
}
