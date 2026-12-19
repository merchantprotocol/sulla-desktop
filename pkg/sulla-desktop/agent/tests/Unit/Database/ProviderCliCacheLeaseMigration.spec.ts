// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { migrationsRegistry } from '../../../database/migrations';
import {
  down as dropProviderCliCacheLeases,
  up as createProviderCliCacheLeases,
} from '../../../database/migrations/0195_create_provider_cli_cache_leases';
import { up as addProviderCliCacheLeaseOwners } from '../../../database/migrations/0196_provider_cli_cache_lease_owners';

/**
 * Runs a function-form migration the way DatabaseManager does: inside one
 * transaction, with the migration receiving the transaction client.
 */
class EmbeddedMigrationRunner {
  constructor(private readonly database: PGlite) {}

  async up(migration: (client: PoolClient) => Promise<void>): Promise<void> {
    await this.database.transaction(async(transaction) => {
      await migration(new EmbeddedTransactionClient(transaction) as unknown as PoolClient);
    });
  }
}

/** The subset of PoolClient the migration uses, backed by a PGlite transaction. */
class EmbeddedTransactionClient {
  constructor(private readonly transaction: Transaction) {}

  query(sql: string, params: unknown[] = []) {
    return this.transaction.query(sql, params);
  }
}

const databases: PGlite[] = [];

function openDatabase(): { database: PGlite; runner: EmbeddedMigrationRunner } {
  const database = new PGlite();
  databases.push(database);
  return { database, runner: new EmbeddedMigrationRunner(database) };
}

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

describe('provider CLI cache lease migration', () => {
  // risk: data integrity — DatabaseManager must run the fenced startup inside a transaction.
  it('registers as a transactional function migration under a unique ledger name', () => {
    const migration = migrationsRegistry.find(entry => entry.name === '0195_create_provider_cli_cache_leases');

    expect(migration).toBeDefined();
    expect(typeof migration?.up).toBe('function');
    expect(migration && 'transactional' in migration ? migration.transactional : undefined).not.toBe(false);
  });

  // risk: data integrity — every supported cross-process lease must persist and rollback cleanly.
  it('creates/removes the lease table idempotently', async() => {
    const { database, runner } = openDatabase();
    await runner.up(createProviderCliCacheLeases);
    await runner.up(createProviderCliCacheLeases);
    await database.query(`INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES
      ('00000000-0000-4000-8000-000000000001', 'shared'),
      ('00000000-0000-4000-8000-000000000002', 'exclusive')`);

    const leases = await database.query<{ lease_mode: string }>(
      'SELECT lease_mode FROM provider_cli_cache_leases ORDER BY lease_mode',
    );
    expect(leases.rows.map(row => row.lease_mode)).toEqual(['exclusive', 'shared']);

    await database.exec(dropProviderCliCacheLeases);
    await database.exec(dropProviderCliCacheLeases);
    const table = await database.query<{ table_exists: boolean }>(
      `SELECT to_regclass('provider_cli_cache_leases') IS NOT NULL AS table_exists`,
    );
    expect(table.rows[0]?.table_exists).toBe(false);
  });

  // risk: data integrity — a second starter re-running the migration must not lose existing leases.
  it('keeps existing lease rows when a second starter re-runs the migration', async() => {
    const { database, runner } = openDatabase();
    await runner.up(createProviderCliCacheLeases);
    await database.query(
      'INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ($1::uuid, $2)',
      ['00000000-0000-4000-8000-000000000005', 'shared'],
    );

    await runner.up(createProviderCliCacheLeases);

    const count = await database.query<{ count: number }>('SELECT count(*)::int AS count FROM provider_cli_cache_leases');
    expect(count.rows[0]?.count).toBe(1);
  });

  // risk: data integrity — unsupported lease states and duplicate lease identities must be rejected.
  it('rejects unsupported modes and duplicate lease ids', async() => {
    const { database, runner } = openDatabase();
    await runner.up(createProviderCliCacheLeases);
    await database.query(
      'INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ($1::uuid, $2)',
      ['00000000-0000-4000-8000-000000000003', 'shared'],
    );

    await expect(database.query(
      'INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ($1::uuid, $2)',
      ['00000000-0000-4000-8000-000000000004', 'unsupported'],
    )).rejects.toThrow();
    await expect(database.query(
      'INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ($1::uuid, $2)',
      ['00000000-0000-4000-8000-000000000003', 'exclusive'],
    )).rejects.toThrow();

    const count = await database.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM provider_cli_cache_leases',
    );
    expect(count.rows[0]?.count).toBe(1);
  });

  // risk: availability — owner columns must apply after 0195, survive a re-run, and keep existing rows as previous-session rows.
  it('adds lease owner identity idempotently and keeps pre-owner rows recoverable', async() => {
    const { database, runner } = openDatabase();
    await runner.up(createProviderCliCacheLeases);
    await database.query("INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ('00000000-0000-4000-8000-000000000001', 'exclusive')");

    await runner.up(addProviderCliCacheLeaseOwners);
    await runner.up(addProviderCliCacheLeaseOwners);

    const rows = await database.query<{ owner_session_id: string | null; has_created_at: boolean }>(
      'SELECT owner_session_id, created_at IS NOT NULL AS has_created_at FROM provider_cli_cache_leases');
    expect(rows.rows).toEqual([{ owner_session_id: null, has_created_at: true }]);
    expect(migrationsRegistry.findIndex(entry => entry.name === '0196_provider_cli_cache_lease_owners'))
      .toBeGreaterThan(migrationsRegistry.findIndex(entry => entry.name === '0195_create_provider_cli_cache_leases'));
  });
});
