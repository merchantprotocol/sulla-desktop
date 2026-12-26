// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type pg from 'pg';

type Queryable = Pick<pg.PoolClient, 'query'>;

/**
 * The statements the Files migrator runs on its one dedicated connection: the cross-process
 * advisory lock, the applied-migrations ledger, and running a migration script.
 */
export class SchemaMigrationRepository {
  /** Startup connectivity probe; throws while Postgres is unreachable. */
  async ping(db:Pick<pg.Pool, 'query'>):Promise<void> { await db.query('SELECT 1') }

  /** Terminates other sessions tagged with the migrator's application name. */
  async terminatePeers(client:Queryable, applicationName:string):Promise<void> {
    await client.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE application_name=$1 AND pid<>pg_backend_pid()`, [applicationName]);
  }

  async lock(client:Queryable, key:number):Promise<void> { await client.query('SELECT pg_advisory_lock($1)', [key]) }
  async unlock(client:Queryable, key:number):Promise<void> { await client.query('SELECT pg_advisory_unlock($1)', [key]) }

  async tagSession(client:Queryable, applicationName:string):Promise<void> {
    await client.query("SELECT set_config('application_name',$1,false)", [applicationName]);
  }

  async ensureLedger(client:Queryable):Promise<void> {
    await client.query('CREATE TABLE IF NOT EXISTS files_schema_migrations(version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
  }

  async isApplied(client:Queryable, version:string):Promise<boolean> {
    return Boolean((await client.query('SELECT 1 FROM files_schema_migrations WHERE version=$1', [version])).rowCount);
  }

  async recordApplied(client:Queryable, version:string):Promise<void> {
    await client.query('INSERT INTO files_schema_migrations(version) VALUES($1)', [version]);
  }

  async runScript(client:Queryable, sql:string):Promise<void> { await client.query(sql) }

  /**
   * Drops `index` only when an interrupted CREATE INDEX CONCURRENTLY left it INVALID, so the
   * following IF NOT EXISTS build recreates it instead of silently keeping an unusable index.
   * `index` is a validated lowercase identifier. Must run outside a transaction.
   */
  async dropInvalidIndex(client:Queryable, index:string):Promise<boolean> {
    const invalid = await client.query('SELECT 1 FROM pg_index WHERE indexrelid=to_regclass($1) AND NOT indisvalid', [index]);
    if (!invalid.rowCount) return false;
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${ index }"`);
    return true;
  }

  /** Runs `work` with no statement timeout on this session (concurrent index builds outlast the pool default), then restores it. */
  async withoutStatementTimeout<T>(client:Queryable, work:() => Promise<T>):Promise<T> {
    await client.query('SET statement_timeout = 0');
    try { return await work() } finally { await client.query('RESET statement_timeout') }
  }

  /** Whether the optional pgvector table exists, and whether the extension could be installed. */
  async vectorReadiness(client:Queryable):Promise<{ ready:boolean; available:boolean }> {
    return (await client.query("SELECT to_regclass('file_search_vectors') IS NOT NULL ready, EXISTS(SELECT 1 FROM pg_available_extensions WHERE name='vector') available")).rows[0];
  }
}
