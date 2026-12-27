// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Test-only harness for the legacy local-vault crypto characterization (M3 S7a).
// Runs the real vault migrations on a real Postgres: SULLA_TEST_DATABASE_URL when set (a throwaway schema),
// otherwise an in-process PGlite. It then drives the real LocalVaultAuthority, exactly as the human vault
// page does (control identity -> human session -> unlock / list / reveal / recover / backup).

import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

import type { Database } from '../../../../../services/sulla-vault/src/db';
import { SYNC_SCHEMA_SQL } from '../../../../../services/sulla-vault/src/browserEnvelope/schema';
import { LocalVaultAuthority } from '../../../../../services/sulla-vault/src/localAuthority';

const { Pool } = pg;

/**
 * PGlite returns bytea as Uint8Array; node-postgres returns Buffer. The vault code relies on Buffer
 * (the backup export serializes bytea through Buffer#toJSON), so rows are normalized to what `pg` returns.
 */
class PgliteQueryClient {
  constructor(private readonly db: PGlite) {}

  async query<T>(sql: string, values?: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    const result = await this.db.query<Record<string, unknown>>(sql, values) as { rows: Record<string, unknown>[]; affectedRows?: number };
    const rows = result.rows.map(row => {
      const normalized: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) normalized[key] = value instanceof Uint8Array && !Buffer.isBuffer(value) ? Buffer.from(value) : value;
      return normalized as T;
    });
    return { rows, rowCount: result.affectedRows || rows.length };
  }

  release(): void { /* single embedded connection */ }
}

export class LegacyVaultDatabase {
  private pool: pg.Pool | null = null;
  private pglite: PGlite | null = null;
  private schema = '';
  private database: Database | null = null;

  constructor(private readonly url = process.env.SULLA_TEST_DATABASE_URL ?? '') {}

  get db(): Database {
    if (!this.database) throw new Error('database not initialized');
    return this.database;
  }

  get engine(): 'postgres' | 'pglite' { return this.pool ? 'postgres' : 'pglite' }

  async open(): Promise<this> {
    if (this.url) {
      this.schema = `legacy_crypto_${ randomUUID().replaceAll('-', '') }`;
      this.pool = new Pool({ connectionString: this.url, options: `-csearch_path=${ this.schema },pg_catalog,public` });
      await this.pool.query(`CREATE SCHEMA "${ this.schema }"`);
      this.database = this.pool;
    } else {
      this.pglite = new PGlite();
      const client = new PgliteQueryClient(this.pglite);
      this.database = Object.assign(client, { connect: async() => client }) as unknown as Database;
    }
    const dir = resolve(process.cwd(), 'services/sulla-vault/migrations');
    for (const file of (await readdir(dir)).filter(name => /^\d{3}_.+\.sql$/.test(name)).sort()) {
      const sql = await readFile(resolve(dir, file), 'utf8');
      if (this.pglite) await this.pglite.exec(sql.replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''));
      else await this.db.query(sql.replaceAll('public.audit_log', `"${ this.schema }".audit_log`));
    }
    if (this.pglite) await this.pglite.exec(SYNC_SCHEMA_SQL);
    else await this.db.query(SYNC_SCHEMA_SQL);
    return this;
  }

  /**
   * Makes the database clock read a fixed instant. PGlite's clock is the JS clock, so a pinned `Date.now`
   * already pins it; a real Postgres reads wall time. On Postgres an unqualified `now()` resolves to this
   * schema's `now()` because the search path lists the schema before pg_catalog. Column defaults were bound
   * when the migrations ran, so `now()` / CURRENT_TIMESTAMP defaults are rewritten to the same instant.
   */
  async pinClock(atMs: number): Promise<void> {
    const instant = new Date(atMs).toISOString();
    if (this.pool) {
      await this.db.query(`CREATE FUNCTION "${ this.schema }".now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT '${ instant }'::timestamptz $$`);
    }
    const columns = await this.db.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND (column_default ILIKE '%now()%' OR column_default ILIKE '%current_timestamp%')
        ORDER BY table_name, column_name`);
    for (const column of columns.rows) {
      await this.db.query(`ALTER TABLE "${ column.table_name }" ALTER COLUMN "${ column.column_name }" SET DEFAULT '${ instant }'::timestamptz`);
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.query(`DROP SCHEMA IF EXISTS "${ this.schema }" CASCADE`);
      await this.pool.end();
    }
    await this.pglite?.close();
  }

  /** sha256 of the whole `users` row (every column, Postgres-canonical jsonb text). Any write changes it (updated_at). */
  async userRowDigest(userId: string): Promise<string> {
    return this.digest('SELECT to_jsonb(u)::text AS row FROM users u WHERE id=$1', [userId]);
  }

  /** sha256 of the stored key material only (no timestamps): comparable to the committed fixture. */
  async userKeyMaterialDigest(userId: string): Promise<string> {
    return this.digest(`SELECT jsonb_build_array(id, email, encode(login_hash_salt,'base64'), encode(login_hash_verifier,'base64'),
      public_key, encrypted_private_key, encrypted_user_key, kdf)::text AS row FROM users WHERE id=$1`, [userId]);
  }

  /** sha256 of every item row owned by the user, in id order. */
  async itemRowsDigest(userId: string): Promise<string> {
    return this.digest(`SELECT coalesce(jsonb_agg(to_jsonb(i) ORDER BY i.id), '[]'::jsonb)::text AS row FROM items i WHERE owner_user_id=$1`, [userId]);
  }

  /** sha256 of the recovery row. */
  async recoveryRowDigest(userId: string): Promise<string> {
    return this.digest('SELECT to_jsonb(r)::text AS row FROM local_vault_recovery r WHERE user_id=$1', [userId]);
  }

  private async digest(sql: string, values: unknown[]): Promise<string> {
    const result = await this.db.query<{ row: string | null }>(sql, values);
    if (!result.rowCount || result.rows[0].row === null) throw new Error('row not found for digest');
    return createHash('sha256').update(result.rows[0].row).digest('hex');
  }
}

/** A real LocalVaultAuthority in desktop mode with synthetic, distinct service credentials. */
export class LegacyVaultAuthorityDriver {
  static readonly CONTROL_ID = 'control';
  static readonly CONTROL_TOKEN = 'c'.repeat(40);

  readonly authority: LocalVaultAuthority;
  private session: { sessionId: string; csrf: string } | null = null;

  constructor(db: Database) {
    this.authority = new LocalVaultAuthority(db, {
      mode: 'desktop', port: 0, databaseUrl: 'postgresql://synthetic/unused', extensionOrigins: [],
      bootstrapServiceId: 'bootstrap', bootstrapServiceToken: 'b'.repeat(40),
      controlServiceId: LegacyVaultAuthorityDriver.CONTROL_ID, controlServiceToken: LegacyVaultAuthorityDriver.CONTROL_TOKEN,
      approvalServiceId: 'approval', approvalServiceToken: 'a'.repeat(40),
      brokerServiceId: 'broker', brokerServiceToken: 'r'.repeat(40),
      filesServiceId: 'files', filesServiceToken: 'f'.repeat(40),
    } as unknown as ConstructorParameters<typeof LocalVaultAuthority>[1]);
  }

  private get current(): { sessionId: string; csrf: string } {
    if (!this.session) this.session = this.authority.createHumanSession(LegacyVaultAuthorityDriver.CONTROL_ID, LegacyVaultAuthorityDriver.CONTROL_TOKEN);
    return this.session;
  }

  private remember<T extends { sessionId: string; csrf: string }>(next: T): T {
    this.session = { sessionId: next.sessionId, csrf: next.csrf };
    return next;
  }

  /**
   * Unlocks with an already-derived master key through the same `activateMasterKey` step the OS-cache
   * (bootstrap) unlock uses, skipping only the Argon2 derivation. The caller's key is not consumed.
   */
  async activate(masterKey: Uint8Array): Promise<{ sessionId: string; csrf: string }> {
    const copy = Uint8Array.from(masterKey);
    try {
      await this.authority.runSecurityOperation(() => this.authority.activateMasterKey(copy));
    } finally {
      copy.fill(0);
    }
    this.session = null;
    return this.humanSession();
  }

  /** The driver's current human session (created on first use; `unlocked` once the vault holds keys). */
  humanSession(): { sessionId: string; csrf: string } {
    return this.current;
  }

  /** The vault master key for `password`, derived with the KDF stored on the account (one real Argon2 run). */
  async deriveMasterKey(password: string): Promise<Uint8Array> {
    const stored = await this.authority.userRepository.findActiveKdf<{ kdf: unknown }>();
    const crypto = await this.authority.localCryptoProvider.get();
    const kdf = stored.rowCount ? crypto.readKdf(stored.rows[0].kdf)?.passwordKdf() : undefined;
    if (!kdf) throw new Error('the vault account has no password KDF yet');
    return crypto.credential.deriveMasterKey(password, kdf);
  }

  async unlock(password: string) { const s = this.current; return this.remember(await this.authority.unlockHumanSession(s.sessionId, s.csrf, password)) }
  async lock() { const s = this.current; return this.remember(await this.authority.lockHumanSession(s.sessionId, s.csrf)) }
  list() { const s = this.current; return this.authority.listHumanItems(s.sessionId, s.csrf) }
  reveal(itemId: string) { const s = this.current; return this.authority.revealHumanItem(s.sessionId, s.csrf, itemId) }
  save(input: Parameters<LocalVaultAuthority['saveHumanItem']>[2]) { const s = this.current; return this.authority.saveHumanItem(s.sessionId, s.csrf, input) }
  changePassword(current: string, next: string) { const s = this.current; return this.authority.changeHumanPassword(s.sessionId, s.csrf, current, next) }
  configureRecovery(code: string) { const s = this.current; return this.authority.configureHumanRecovery(s.sessionId, s.csrf, code) }
  async recover(code: string, nextPassword: string) { const s = this.current; return this.remember(await this.authority.recoverHumanSession(s.sessionId, s.csrf, code, nextPassword)) }
  exportBackup(password: string) { const s = this.current; return this.authority.exportHumanBackup(s.sessionId, s.csrf, password) }
  importBackup(password: string, envelope: Parameters<LocalVaultAuthority['importHumanBackup']>[3]) { const s = this.current; return this.authority.importHumanBackup(s.sessionId, s.csrf, password, envelope) }
  status() { return this.authority.status() }
}

/**
 * Every row and sequence position of the migrated vault schema, copied once into a side schema of the same
 * database and put back on demand: TRUNCATE every table, re-insert the copied rows (triggers and FK checks
 * off, so the stored values come back byte-for-byte) and reset every sequence.
 */
class LegacyVaultSnapshot {
  private static readonly SCHEMA = 'legacy_vault_snapshot';

  private constructor(private readonly db: Database, private readonly statements: string[]) {}

  static async capture(db: Database): Promise<LegacyVaultSnapshot> {
    const schema = (await db.query<{ name: string }>('SELECT current_schema() AS name')).rows[0].name;
    const tables = (await db.query<{ name: string }>('SELECT tablename AS name FROM pg_tables WHERE schemaname=$1 ORDER BY tablename', [schema])).rows;
    const sequences = (await db.query<{ name: string; last: string | null }>(
      'SELECT sequencename AS name, last_value::text AS last FROM pg_sequences WHERE schemaname=$1 ORDER BY sequencename', [schema])).rows;
    const live = (name: string) => `${ LegacyVaultSnapshot.ident(schema) }.${ LegacyVaultSnapshot.ident(name) }`;
    const copy = (name: string) => `${ LegacyVaultSnapshot.ident(LegacyVaultSnapshot.SCHEMA) }.${ LegacyVaultSnapshot.ident(name) }`;

    await db.query(`CREATE SCHEMA ${ LegacyVaultSnapshot.ident(LegacyVaultSnapshot.SCHEMA) }`);
    const statements = ['SET LOCAL session_replication_role = replica', `TRUNCATE ${ tables.map(table => live(table.name)).join(', ') } CASCADE`];
    for (const table of tables) {
      await db.query(`CREATE TABLE ${ copy(table.name) } AS SELECT * FROM ${ live(table.name) }`);
      const rows = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${ copy(table.name) }`);
      if (rows.rows[0].n > 0) statements.push(`INSERT INTO ${ live(table.name) } OVERRIDING SYSTEM VALUE SELECT * FROM ${ copy(table.name) }`);
    }
    for (const sequence of sequences) {
      statements.push(sequence.last === null
        ? `ALTER SEQUENCE ${ live(sequence.name) } RESTART`
        : `SELECT setval('${ live(sequence.name).replaceAll("'", "''") }', ${ BigInt(sequence.last) }, true)`);
    }
    return new LegacyVaultSnapshot(db, statements);
  }

  /** Runs in one transaction; a failed restore rolls back instead of leaving a half-reset database. */
  async restore(): Promise<void> {
    await this.db.query('BEGIN');
    try {
      for (const statement of this.statements) await this.db.query(statement);
      await this.db.query('COMMIT');
    } catch (error) {
      await this.db.query('ROLLBACK');
      throw error;
    }
  }

  private static ident(name: string): string {
    return `"${ name.replaceAll('"', '""') }"`;
  }
}

/**
 * One migrated in-process PGlite per spec file whose vault account was created by a real first password
 * unlock (production KDF). `checkout()` puts the database back to exactly that state and returns a brand-new
 * LocalVaultAuthority unlocked with the master key derived once here, so every test starts from identical,
 * unshared vault state without replaying the migrations, booting another PGlite or re-running Argon2.
 */
export class LegacyVaultTemplate {
  private constructor(
    readonly database: LegacyVaultDatabase,
    private readonly snapshot: LegacyVaultSnapshot,
    private readonly masterKey: Uint8Array,
  ) {}

  static async create(password: string): Promise<LegacyVaultTemplate> {
    const database = await new LegacyVaultDatabase('').open();
    try {
      const first = new LegacyVaultAuthorityDriver(database.db);
      await first.unlock(password);
      const masterKey = await first.deriveMasterKey(password);
      first.authority.lockNow();
      return new LegacyVaultTemplate(database, await LegacyVaultSnapshot.capture(database.db), masterKey);
    } catch (error) {
      await database.close();
      throw error;
    }
  }

  /** Restores the template state and returns a fresh, unlocked authority driver over it. */
  async checkout(): Promise<LegacyVaultAuthorityDriver> {
    await this.snapshot.restore();
    const driver = new LegacyVaultAuthorityDriver(this.database.db);
    await driver.activate(this.masterKey);
    return driver;
  }

  async close(): Promise<void> {
    this.masterKey.fill(0);
    await this.database.close();
  }
}
