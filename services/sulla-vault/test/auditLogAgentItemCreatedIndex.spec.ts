// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S3b, live acceptance 2026-12-23): with agents running, vault item listings ran an
// EXISTS (... item_id = items.id AND action = 'agent_vault_item_created') probe per item against
// an audit_log of millions of rows. Vault migration 023 adds a tiny partial index for that action,
// built CONCURRENTLY outside a transaction. On a disposable real Postgres database (synthetic
// fixtures only) these specs prove 023 applies through VaultMigrator outside a transaction, is
// idempotent, repairs an invalid remnant, and that listIntegrationMetadata's EXISTS uses it.
import { randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Database } from '../src/db.js';
import { VaultMigrator } from '../src/database/VaultMigrator.js';
import { PostgresVaultItemRepository } from '../src/repositories/PostgresVaultItemRepositories.js';

const url = process.env.SULLA_TEST_DATABASE_URL ?? '';
const dbDescribe = url ? describe : process.env.CI ? describe : describe.skip;
const INDEX = 'audit_log_agent_item_created_idx';
const VERSION = '023_index_audit_log_agent_item_created';
const SOURCE_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../src/database');

/** A throwaway database (vault migrations target `public`), created and dropped by this spec. */
class DisposableVaultDatabase {
  readonly name = `vault_a14_${ randomBytes(6).toString('hex') }`;
  pool!: pg.Pool;
  private readonly admin = new pg.Pool({ connectionString: url, max: 1 });

  async create(): Promise<void> {
    await this.admin.query(`CREATE DATABASE "${ this.name }"`);
    const target = new URL(url);
    target.pathname = `/${ this.name }`;
    this.pool = new pg.Pool({ connectionString: target.toString(), max: 4 });
    // drop() force-drops the database, which can terminate a connection pool.end() is still closing. pg-pool
    // then emits that 57P01 on the pool; unheard, it fails the whole run although every test passed.
    this.pool.on('error', (error: Error & { code?: string }) => {
      if (error.code !== '57P01') throw error;
    });
  }

  async drop(): Promise<void> {
    await this.pool?.end();
    await this.admin.query(`DROP DATABASE IF EXISTS "${ this.name }" WITH (FORCE)`);
    await this.admin.end();
  }
}

/** Wraps db.connect() so every statement the migrator sends is logged with its transaction state. */
class TransactionTracingDatabase {
  readonly statements: Array<{ sql: string; inTransaction: boolean }> = [];

  constructor(private readonly pool: pg.Pool) {}

  asDatabase(): Database {
    return { connect: async() => this.trace(await this.pool.connect()) } as unknown as Database;
  }

  private trace(client: pg.PoolClient): pg.PoolClient {
    let inTransaction = false;
    const statements = this.statements;
    return new Proxy(client, { get(target, property, receiver) {
      if (property !== 'query') return Reflect.get(target, property, receiver);
      return (text: string, ...rest: unknown[]) => {
        const sql = String(text).trim();
        if (/^BEGIN\b/i.test(sql)) inTransaction = true;
        statements.push({ sql, inTransaction });
        if (/^(COMMIT|ROLLBACK)\b/i.test(sql)) inTransaction = false;
        return (target.query as any)(text, ...rest);
      };
    } });
  }
}

class VaultIndexCatalog {
  constructor(private readonly pool: pg.Pool) {}

  async index(): Promise<{ oid: number; valid: boolean; unique: boolean; predicate: string | null } | undefined> {
    const { rows: [row] } = await this.pool.query(`
      SELECT i.indexrelid::int AS oid, i.indisvalid AND i.indisready AS valid, i.indisunique AS unique,
        pg_get_expr(i.indpred, i.indrelid) AS predicate
      FROM pg_index i WHERE i.indexrelid = to_regclass($1)`, [`public.${ INDEX }`]);
    return row;
  }

  async applied(): Promise<boolean> {
    return (await this.pool.query('SELECT 1 FROM vault_schema_migrations WHERE version = $1', [VERSION])).rowCount === 1;
  }
}

/** Synthetic owner, items and a large audit_log where only a few rows record agent-created items. */
class VaultAuditFixture {
  readonly ownerId = randomUUID();

  constructor(private readonly pool: pg.Pool) {}

  async seed(): Promise<void> {
    await this.pool.query(`INSERT INTO users (id, email, login_hash_salt, login_hash_verifier, public_key, encrypted_private_key, encrypted_user_key, kdf)
      VALUES ($1, 'synthetic@example.invalid', '\\x00', '\\x00', 'pk', '{}', '{}', '{}')`, [this.ownerId]);
    await this.pool.query(`INSERT INTO items (owner_user_id, item_type, ciphertext, encrypted_item_key, integration_ref)
      SELECT $1, CASE WHEN n % 3 = 0 THEN 'login' ELSE 'apiKey' END, '{}', '{}',
        CASE WHEN n % 3 = 0 THEN NULL ELSE 'website/site-' || n END
      FROM generate_series(1, 300) n`, [this.ownerId]);
    await this.pool.query(`INSERT INTO audit_log (actor_user_id, item_id, action)
      SELECT $1, (SELECT id FROM items ORDER BY id OFFSET (n % 300) LIMIT 1),
        CASE WHEN n % 500 = 0 THEN 'agent_vault_item_created' ELSE 'vault_item_read' END
      FROM generate_series(1, 60000) n`, [this.ownerId]);
    await this.pool.query('ANALYZE items');
    await this.pool.query('ANALYZE audit_log');
  }

  /** EXPLAIN of the exact listIntegrationMetadata statement, via the repository's own SQL. */
  async listIntegrationMetadataPlan(): Promise<string> {
    let plan = '';
    const explaining = { query: async(text: string, values: unknown[]) => {
      const { rows } = await this.pool.query(`EXPLAIN (COSTS OFF) ${ text }`, values as any[]);
      plan = rows.map(row => row['QUERY PLAN']).join('\n');
      return await this.pool.query(text, values as any[]);
    } };
    await new PostgresVaultItemRepository(this.pool as unknown as Database).listIntegrationMetadata([this.ownerId, 'website', null], explaining as any);
    return plan;
  }
}

dbDescribe('vault migration 023 agent-created audit index on real Postgres (A14 S3b)', () => {
  const database = new DisposableVaultDatabase();
  let catalog: VaultIndexCatalog;
  let fixture: VaultAuditFixture;
  const migrator = new VaultMigrator(SOURCE_DIR);

  beforeAll(async() => {
    await database.create();
    catalog = new VaultIndexCatalog(database.pool);
    fixture = new VaultAuditFixture(database.pool);
  }, 120_000);
  afterAll(async() => { await database.drop() }, 60_000);

  it('applies 023 through VaultMigrator outside a transaction and records it once', async() => {
    // risk: boot failure — CREATE INDEX CONCURRENTLY inside a transaction aborts vault startup
    const tracing = new TransactionTracingDatabase(database.pool);
    await migrator.migrate(tracing.asDatabase());

    const build = tracing.statements.filter(s => s.sql.includes(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ INDEX }`));
    expect(build).toHaveLength(1);
    expect(build[0].inTransaction).toBe(false);
    expect(await catalog.index()).toMatchObject({ valid: true, unique: false, predicate: "(action = 'agent_vault_item_created'::text)" });
    expect(await catalog.applied()).toBe(true);
  }, 120_000);

  it('is idempotent: a rerun, and a rerun after a lost ledger row, keep the same valid index', async() => {
    // risk: boot failure / duplicate work on every vault restart
    const before = await catalog.index();
    await migrator.migrate(database.pool as unknown as Database);
    expect((await catalog.index())?.oid).toBe(before?.oid);

    await database.pool.query('DELETE FROM vault_schema_migrations WHERE version = $1', [VERSION]);
    await migrator.migrate(database.pool as unknown as Database);
    expect(await catalog.index()).toMatchObject({ oid: before?.oid, valid: true });
    expect(await catalog.applied()).toBe(true);
  }, 120_000);

  it('rebuilds an invalid remnant left by an interrupted concurrent build', async() => {
    // risk: an interrupted build recorded as done would leave listings on the large audit_log forever
    await fixture.seed();
    await database.pool.query(`DROP INDEX CONCURRENTLY public.${ INDEX }`);
    // Two agent-created rows for one item make a UNIQUE concurrent build fail and leave an invalid index behind.
    await database.pool.query(`INSERT INTO audit_log (actor_user_id, item_id, action)
      SELECT $1, id, 'agent_vault_item_created' FROM (SELECT id FROM items ORDER BY id LIMIT 1) i, generate_series(1, 2)`, [fixture.ownerId]);
    await expect(database.pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${ INDEX } ON public.audit_log(item_id) WHERE action = 'agent_vault_item_created'`))
      .rejects.toMatchObject({ code: '23505' });
    expect(await catalog.index()).toMatchObject({ valid: false, unique: true });
    await database.pool.query('DELETE FROM vault_schema_migrations WHERE version = $1', [VERSION]);

    await migrator.migrate(database.pool as unknown as Database);
    expect(await catalog.index()).toMatchObject({ valid: true, unique: false });
    expect(await catalog.applied()).toBe(true);
  }, 120_000);

  it("listIntegrationMetadata's agent-created EXISTS probes use the partial index", async() => {
    // risk: A14 slow-query regression — the per-item EXISTS read the multi-million-row audit_log
    await database.pool.query('ANALYZE audit_log');
    const plan = await fixture.listIntegrationMetadataPlan();
    expect(plan).toContain(INDEX);
    expect(plan).not.toMatch(/Seq Scan on audit_log/);
  }, 120_000);
});
