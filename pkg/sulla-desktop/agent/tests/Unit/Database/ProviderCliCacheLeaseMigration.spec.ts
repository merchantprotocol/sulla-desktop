// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, describe, expect, it } from 'vitest';

import { migrationsRegistry } from '../../../database/migrations';
import {
  down as dropProviderCliCacheLeases,
  up as createProviderCliCacheLeases,
} from '../../../database/migrations/0191_create_provider_cli_cache_leases';

const databases: PGlite[] = [];

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

describe('provider CLI cache lease migration', () => {
  // risk: data integrity — every supported cross-process lease must persist and rollback cleanly.
  it('registers the migration and creates/removes the lease table idempotently', async() => {
    expect(migrationsRegistry.map(migration => migration.name)).toContain('0191_create_provider_cli_cache_leases');

    const database = new PGlite();
    databases.push(database);
    await database.exec(createProviderCliCacheLeases);
    await database.exec(createProviderCliCacheLeases);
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

  // risk: data integrity — unsupported lease states and duplicate lease identities must be rejected.
  it('rejects unsupported modes and duplicate lease ids', async() => {
    const database = new PGlite();
    databases.push(database);
    await database.exec(createProviderCliCacheLeases);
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
});
