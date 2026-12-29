// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S5, live acceptance 2026-12-23): telemetry scope, session telemetry and tool-call
// search match a backend thread on every conversation_history row (no type filter), so the
// type='chat' partial index from 0188 could not serve them and each lookup seq-scanned the table.
// Migration 0227 adds a non-partial expression index. On the real migrated Postgres schema these
// specs prove up/rerun/remnant-repair/down/deferral, and that the real repository SQL for each of
// the three lookups plans an index scan instead of a seq scan.
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ConversationBackendThreadLookupIndex } from '../../../database/migrations/0227_conversation_backend_thread_lookup_index';
import { MigrationDeferred } from '../../../database/migrations/MigrationDeferred';
import { SessionTelemetryRepository } from '../../../database/models/SessionTelemetryRepository';
import { TelemetryScopeRepository } from '../../../database/models/TelemetryScopeRepository';
import { ToolCallSearchRepository } from '../../../database/models/ToolCallSearchRepository';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;
const INDEX = 'idx_conv_history_backend_thread_any';

/** Reads the catalog state of the 0227 index. */
class LookupIndexCatalog {
  constructor(private readonly pool: Pool) {}

  async state(): Promise<{ oid: number; valid: boolean; unique: boolean; partial: boolean; definition: string } | undefined> {
    const { rows: [row] } = await this.pool.query(`
      SELECT i.indexrelid::int AS oid, i.indisvalid AND i.indisready AS valid, i.indisunique AS unique,
        i.indpred IS NOT NULL AS partial, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i WHERE i.indexrelid = to_regclass($1)`, [INDEX]);
    return row;
  }

  async heldAdvisoryLocks(): Promise<number> {
    const { rows: [row] } = await this.pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted`);
    return row.n;
  }
}

/** A migration client on one dedicated connection that counts the statements it sends. */
class CountingMigrationClient implements Pick<PoolClient, 'query'> {
  statements = 0;
  constructor(private readonly client: PoolClient) {}
  readonly query = ((text: string, params?: unknown[]) => { this.statements += 1; return this.client.query(text, params as any[]) }) as PoolClient['query'];
}

/**
 * The repositories' database port, backed by a real pool. Every conversation_history read that
 * filters on backendThreadId is EXPLAINed with its real parameters before it runs.
 */
class ExplainingTelemetryDatabase {
  readonly plans: Array<{ sql: string; plan: string }> = [];

  constructor(private readonly pool: Pool) {}

  async query<T = any>(text: string, params: any[] = []): Promise<T[]> {
    if (/backendThreadId'\s*=\s*(ANY\(|\$)/.test(text)) {
      const { rows } = await this.pool.query(`EXPLAIN (COSTS OFF) ${ text }`, params);
      this.plans.push({ sql: text, plan: rows.map(row => row['QUERY PLAN']).join('\n') });
    }
    return (await this.pool.query(text, params)).rows as T[];
  }

  async withStatementTimeout<T>(_ms: number, work: () => Promise<T>): Promise<T> { return await work() }

  reset(): void { this.plans.length = 0 }
}

dbDescribe('migration 0227 backend-thread lookup index on real Postgres (A14 S5)', () => {
  const database = new TestDatabase();
  let pool: Pool;
  let catalog: LookupIndexCatalog;

  const migrate = async(direction: 'up' | 'down') => {
    const client = await pool.connect();
    try { return await ConversationBackendThreadLookupIndex[direction](client) } finally { client.release() }
  };

  beforeAll(async() => {
    await database.initialize();
    const { Pool: PgPool } = await import('pg');
    pool = new PgPool({ connectionString: database.appUrl(), max: 4 });
    catalog = new LookupIndexCatalog(pool);
    await pool.query(`DELETE FROM conversation_history WHERE id LIKE 'a14-lookup-%'`);
    // A realistic mix: many non-chat rows (the lookups have no type filter) sharing few backend threads.
    await pool.query(`
      INSERT INTO conversation_history (id, thread_id, type, title, status, hidden, source, message_count, created_at, last_active_at, thread_state)
      SELECT 'a14-lookup-' || n, 'a14-lookup-thread-' || n,
        CASE WHEN n % 4 = 0 THEN 'chat' ELSE 'agent' END, 'row ' || n, 'active', FALSE, 'desktop', 0, now(), now(),
        jsonb_build_object('thread', jsonb_build_object('id', 'a14-lookup-thread-' || n, 'backendThreadId', 'a14-backend-' || (n % 5000)))
      FROM generate_series(1, 20000) n`);
  }, 120_000);

  afterAll(async() => {
    // Leave the shared schema migrated as Desktop has it.
    await migrate('up').catch(() => undefined);
    await pool?.query(`DELETE FROM conversation_history WHERE id LIKE 'a14-lookup-%'`).catch(() => undefined);
    await pool?.end();
    await database.dispose();
  });

  it('up creates a valid, non-partial expression index and a rerun keeps the same index', async() => {
    // risk: A14 slow-query regression — a partial or invalid index cannot serve the type-free lookups
    await migrate('down');
    expect(await migrate('up')).toBeUndefined();
    const built = await catalog.state();
    expect(built).toMatchObject({ valid: true, unique: false, partial: false });
    expect(built?.definition).toContain("((thread_state -> 'thread'::text) ->> 'backendThreadId'::text)");

    expect(await migrate('up')).toBeUndefined();
    expect((await catalog.state())?.oid).toBe(built?.oid);
    expect(await catalog.heldAdvisoryLocks()).toBe(0);
  }, 120_000);

  it('rebuilds an invalid remnant left by an interrupted concurrent build', async() => {
    // risk: an interrupted build recorded as done would leave lookups on a seq scan forever
    await migrate('down');
    await expect(pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${ INDEX } ON conversation_history ((thread_state->'thread'->>'backendThreadId'))`))
      .rejects.toMatchObject({ code: '23505' });
    const remnant = await catalog.state();
    expect(remnant).toMatchObject({ valid: false, unique: true });

    expect(await migrate('up')).toBeUndefined();
    const rebuilt = await catalog.state();
    expect(rebuilt).toMatchObject({ valid: true, unique: false, partial: false });
    expect(rebuilt?.oid).not.toBe(remnant?.oid);
  }, 120_000);

  it('down drops the index and is safe to repeat', async() => {
    // risk: irreversible migration
    await migrate('up');
    await migrate('down');
    expect(await catalog.state()).toBeUndefined();
    await migrate('down');
    expect(await catalog.state()).toBeUndefined();
    expect(await catalog.heldAdvisoryLocks()).toBe(0);
  }, 120_000);

  it('defers with one query when another starter holds the build lock, and down refuses', async() => {
    // risk: boot stall — a second starter must not wait minutes on another start's index build
    await migrate('down');
    const holder = await pool.connect();
    const starter = await pool.connect();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtext('conversation_backend_thread_lookup_index:' || 'conversation_history'::regclass::oid::text)::bigint)`);
      const counting = new CountingMigrationClient(starter);
      const started = performance.now();
      const result = await ConversationBackendThreadLookupIndex.up(counting);
      expect(result).toBeInstanceOf(MigrationDeferred);
      expect(counting.statements).toBe(1);
      expect(performance.now() - started).toBeLessThan(2_000);
      expect(await catalog.state()).toBeUndefined();
      await expect(ConversationBackendThreadLookupIndex.down(new CountingMigrationClient(starter))).rejects.toThrow(/Could not drop/);
    } finally {
      warn.mockRestore();
      await holder.query(`SELECT pg_advisory_unlock_all()`);
      holder.release();
      starter.release();
    }
    expect(await migrate('up')).toBeUndefined();
    expect(await catalog.state()).toMatchObject({ valid: true });
  }, 120_000);

  it('the telemetry scope, session telemetry and tool-call search backend-thread lookups plan an index scan', async() => {
    // risk: A14 slow-query regression — each of these lookups seq-scanned conversation_history on every call
    await migrate('up');
    await pool.query('ANALYZE conversation_history');
    const db = new ExplainingTelemetryDatabase(pool);
    const throughIso = new Date(Date.now() + 60_000).toISOString();

    await new TelemetryScopeRepository(db as any).findSeedAndDescendantGraph({ seedIds: ['a14-backend-7'], throughIso, depthCap: 2, rowCap: 100 });
    await new SessionTelemetryRepository(db as any).fetchThreadWalletContext(['a14-backend-7'], [], throughIso, '%wallet%');
    await new ToolCallSearchRepository(db as any).resolveConversation('a14-backend-7');

    expect(db.plans.length).toBeGreaterThanOrEqual(3);
    for (const { plan } of db.plans) {
      expect(plan).toContain(INDEX);
      expect(plan).not.toMatch(/Seq Scan on conversation_history/);
    }
  }, 120_000);
});
