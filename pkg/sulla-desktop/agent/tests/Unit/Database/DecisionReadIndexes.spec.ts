// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { up as createDecisions } from '../../../database/migrations/0098_create_decisions';
import { DecisionReadIndexes } from '../../../database/migrations/0182_index_decision_reads';
import { DecisionRouteTransitionSqlBuilder } from '../../../repositories/DecisionRouteTransitionSqlBuilder';

class DecisionIndexFixture {
  readonly db = new PGlite();
  readonly client = this.db as unknown as Pick<PoolClient, 'query'>;

  async index(name: string) {
    const { rows: [index] } = await this.db.query<{ oid: number; valid: boolean; unique: boolean }>(`
      SELECT i.indexrelid::integer AS oid, i.indisvalid AS valid, i.indisunique AS unique
      FROM pg_index i WHERE i.indexrelid = to_regclass($1)`, [name]);
    return index;
  }

  async advisoryLocks() {
    return (await this.db.query("SELECT objid FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()")).rows;
  }

  async seed() {
    await this.db.exec(`
      INSERT INTO human_decisions (id, session_id, status, updated_at, record)
      SELECT n::text, 'session', CASE WHEN n % 100 = 0 THEN 'pending' ELSE 'answered' END,
        to_timestamp(n),
        jsonb_build_object('conversationId', 'thread-' || n, 'kind', 'question', 'createdAt', n,
          'relatedConversationIds', jsonb_build_array('root-' || (n % 2000)),
          'answerDelivery', CASE WHEN n % 101 = 0 THEN NULL ELSE 'delivered' END,
          'route', jsonb_build_object('authority', 'any', 'holderDeadline', n),
          'payload', jsonb_build_object('answerRoute', CASE WHEN n % 101 = 0 THEN 'direct' ELSE 'inbox' END,
            'blockerDecision', n % 103 = 0, 'blockerJobId', 'job-' || (n % 1000), 'blockerTaskIndex', n % 10))
      FROM generate_series(1, 16000) n;
      ANALYZE human_decisions;`);
  }

  async plan(sql: string, params: unknown[], analyze = true) {
    const { rows } = await this.db.query<Record<'QUERY PLAN', string>>(`EXPLAIN (${analyze ? 'ANALYZE, BUFFERS, ' : ''}COSTS OFF) ${sql}`, params);
    return rows.map(row => row['QUERY PLAN']).join('\n');
  }
}

describe('concurrent decision read indexes', () => {
  let fixture: DecisionIndexFixture;
  const rank = 'idx_human_decisions_rank_updated';

  beforeEach(async () => {
    fixture = new DecisionIndexFixture();
    await fixture.db.exec(createDecisions);
  });
  afterEach(async () => { await fixture.db.close() });

  it('repairs an invalid interrupted-build index and preserves completed builds on retry', async () => {
    // risk: an interrupted DDL build could be recorded as successful without a usable index.
    await fixture.db.exec("INSERT INTO human_decisions (id,session_id,status,record) VALUES ('a','s','pending','{}'),('b','s','pending','{}')");
    await expect(fixture.db.exec(`CREATE UNIQUE INDEX CONCURRENTLY ${rank} ON human_decisions(status)`))
      .rejects.toMatchObject({ code: '23505' });
    expect(await fixture.index(rank)).toMatchObject({ valid: false });
    // A later index name collision must not leave the session lock held. Rows
    // qualifying for routed, recovery, blocker and backfill may have bad legacy timestamps.
    await fixture.db.exec(`INSERT INTO human_decisions (id,session_id,status,record) VALUES
      ('legacy-open','s','pending','{"kind":"question","createdAt":"invalid","route":{"authority":"any"},"payload":{"blockerDecision":true}}'),
      ('legacy-answered','s','answered','{"kind":"question","createdAt":"9999999999999999999999","route":{}}');
      CREATE TABLE unrelated (id text);
      CREATE INDEX idx_human_decisions_open_routed ON unrelated(id)`);
    await expect(DecisionReadIndexes.up(fixture.client)).rejects.toMatchObject({ code: '42P07' });
    expect(await fixture.advisoryLocks()).toEqual([]);
    const built = await fixture.index(rank);
    expect(built).toMatchObject({ valid: true, unique: false });
    await fixture.db.exec("DROP TABLE unrelated");
    await DecisionReadIndexes.up(fixture.client);
    expect(await fixture.advisoryLocks()).toEqual([]);
    expect(await fixture.index('idx_human_decisions_open_routed')).toMatchObject({ valid: true });
    expect(await fixture.index(rank)).toEqual(built);

    await DecisionReadIndexes.down(fixture.client);
    await DecisionReadIndexes.down(fixture.client);
    expect(await fixture.advisoryLocks()).toEqual([]);
    expect(await fixture.index(rank)).toBeUndefined();
    expect(await fixture.index('human_decisions_status')).toMatchObject({ valid: true });
    expect((await fixture.db.query('SELECT id FROM human_decisions ORDER BY id')).rows).toEqual([{ id: 'a' }, { id: 'b' }, { id: 'legacy-answered' }, { id: 'legacy-open' }]);
  });

  it('uses naturally chosen plans for bounded rank and selective decision reads without changing results', async () => {
    // risk: hot polling reads scan and sort settled JSON history instead of bounding work.
    await fixture.seed();
    const queries: Array<[string, unknown[], string]> = [
      ["SELECT record FROM human_decisions ORDER BY (status IN ('pending', 'deferred')) DESC, updated_at DESC LIMIT 500", [], rank],
      ["SELECT record FROM human_decisions WHERE record->>'conversationId'=$1", ['thread-16000'], 'idx_human_decisions_conversation'],
      ["SELECT record FROM human_decisions WHERE COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1", ['root-12'], 'idx_human_decisions_related'],
      [`SELECT record FROM human_decisions WHERE record->>'kind'='question'
        AND record#>>'{payload,blockerDecision}'='true' AND record#>>'{payload,blockerJobId}'=$1
        AND record#>>'{payload,blockerTaskIndex}'=$2
        ORDER BY (record->>'createdAt')::bigint DESC,id DESC LIMIT 1`, ['job-103', '3'], 'idx_human_decisions_blocker_task'],
      [`SELECT record FROM human_decisions WHERE record->>'kind'='question' AND record#>>'{route,authority}'='any'
        AND status IN ('pending','deferred') AND COALESCE(record->>'attention','active')='active'
        ORDER BY (record->>'createdAt')::bigint ASC`, [], 'idx_human_decisions_open_routed'],
      [`SELECT record FROM human_decisions WHERE record->>'kind'='question' AND status='answered'
        AND record->>'answerDelivery' IS NULL AND record ? 'route'
        ORDER BY (record->>'createdAt')::bigint ASC`, [], 'idx_human_decisions_routed_recovery'],
      [`SELECT id FROM human_decisions WHERE status IN ('pending','deferred')
        AND NOT (record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox')
        AND ((record->>'kind'='approval' AND (NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL) AND (record->>'expiresAt')::bigint <= $2)
          OR (NOT (record->>'kind'='approval' AND (NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL))
            AND (session_id <> $1 OR (record->>'expiresAt')::bigint <= $2)))`, ['other-session', 1000], 'idx_human_decisions_expiry_candidates'],
      [`SELECT d.id FROM human_decisions d
        WHERE d.record#>'{payload,publishBatch}' IS NULL AND d.status NOT IN ('answered','approved','denied')
          AND COALESCE(d.record->>'attention','') NOT IN ('dismissed','answered')
          AND ((d.record->>'kind'='question' AND (d.record->>'attention'='active' OR d.status IN ('pending','deferred')))
            OR (d.record->>'kind'='approval' AND d.status IN ('pending','deferred') AND COALESCE((d.record->>'expiresAt')::bigint, 0) > $1))
          AND NOT EXISTS (SELECT 1 FROM decision_chat_cards c WHERE c.decision_id = d.id)
          ORDER BY (d.record->>'createdAt')::bigint ASC NULLS LAST, d.id LIMIT $2`, [1000, 50], 'idx_human_decisions_card_backfill'],
    ];
    await fixture.db.exec("CREATE TABLE decision_chat_cards (decision_id TEXT PRIMARY KEY); INSERT INTO decision_chat_cards VALUES ('100')");
    const holder = new DecisionRouteTransitionSqlBuilder().advanceHolder(
      'question', '100', -1, { kind: 'system', threadId: 'thread-100' }, { holderIndex: 0 },
      { threadId: 'thread-100', agentId: 'agent', action: 'timeout', at: 100 }, 100,
    );
    const holderBaseline = await fixture.plan(holder.sql, holder.params, false);
    expect(holderBaseline).toContain('Index Scan using human_decisions_pkey');
    const before = [];
    for (const [sql, params] of queries) {
      before.push({
        rows: (await fixture.db.query(sql, params)).rows,
        plan: process.env.SULLA_EXPLAIN_DECISION_INDEXES ? await fixture.plan(sql, params) : '',
      });
    }
    await DecisionReadIndexes.up(fixture.client);
    await fixture.db.exec('ANALYZE human_decisions');
    for (const [i, [sql, params, index]] of queries.entries()) {
      const plan = await fixture.plan(sql, params);
      expect(plan).toContain(index);
      const rows = (await fixture.db.query(sql, params)).rows;
      if (sql.includes('ORDER BY')) expect(rows).toEqual(before[i].rows);
      else expect(rows.map(row => JSON.stringify(row)).sort()).toEqual(before[i].rows.map(row => JSON.stringify(row)).sort());
      if (before[i].plan) console.info(`${index}\nBEFORE\n${before[i].plan}\nAFTER\n${plan}`);
    }
    const holderAfter = await fixture.plan(holder.sql, holder.params, false);
    expect(holderAfter).toContain('Index Scan using human_decisions_pkey');
    if (process.env.SULLA_EXPLAIN_DECISION_INDEXES) {
      console.info('Actual holder UPDATE (before/after):', holderBaseline, holderAfter);
      console.info('Recursive OR scope (after):', await fixture.plan(`WITH RECURSIVE threads(id) AS (
        SELECT $1::text UNION SELECT threads.id || '-child' FROM threads WHERE threads.id=$1
      ) SELECT record FROM human_decisions WHERE record->>'conversationId' IN (SELECT id FROM threads)
        OR COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1`, ['root-12']));
    }
  }, 60_000);
});
