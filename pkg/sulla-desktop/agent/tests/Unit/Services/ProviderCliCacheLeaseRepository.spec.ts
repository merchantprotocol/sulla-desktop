// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterEach, describe, expect, it } from 'vitest';

import { up as createProviderCliCacheLeases } from '../../../database/migrations/0192_create_provider_cli_cache_leases';
import { ProviderCliCacheOwnershipUnavailableError } from '@pkg/backend/ProviderCliCacheOwnership';
import { PostgresProviderCliCacheLeaseRepository } from '@pkg/main/vmStorageRetention/repositories/ProviderCliCacheLeaseRepository';

/** PostgresClient.transaction backed by an embedded Postgres, so the real SQL runs. */
class EmbeddedTransactionDatabase {
  constructor(private readonly database: PGlite) {}

  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.database.transaction(async(transaction) => {
      const client = { query: (sql: string, params: unknown[] = []) => transaction.query(sql, params) };
      return await callback(client as unknown as PoolClient);
    });
  }

  async leaseModes(): Promise<string[]> {
    const rows = await this.database.query<{ lease_mode: string }>('SELECT lease_mode FROM provider_cli_cache_leases ORDER BY lease_mode');
    return rows.rows.map(row => row.lease_mode);
  }
}

const databases: PGlite[] = [];

async function openRepository(): Promise<{ database: EmbeddedTransactionDatabase; leases: PostgresProviderCliCacheLeaseRepository }> {
  const embedded = new PGlite();
  databases.push(embedded);
  const database = new EmbeddedTransactionDatabase(embedded);
  await database.transaction(createProviderCliCacheLeases);
  return { database, leases: new PostgresProviderCliCacheLeaseRepository(database) };
}

afterEach(async() => {
  await Promise.all(databases.splice(0).map(database => database.close()));
});

describe('PostgresProviderCliCacheLeaseRepository', () => {
  // risk: data loss — cleanup must not get an exclusive lease while a running agent holds a shared one.
  it('refuses exclusive cleanup admission while any shared lease is held, and writes no row', async() => {
    const { database, leases } = await openRepository();
    const shared = await leases.acquireShared();

    await expect(leases.tryAcquireExclusive({ timeoutMs: 0 })).resolves.toBeUndefined();
    expect(await database.leaseModes()).toEqual(['shared']);

    await shared.release();
    const exclusive = await leases.tryAcquireExclusive({ timeoutMs: 0 });
    expect(exclusive).toBeDefined();
    expect(await database.leaseModes()).toEqual(['exclusive']);
  });

  // risk: data loss — a new agent start must fail closed while cleanup holds the exclusive lease.
  it('fails shared admission closed while an exclusive lease is held', async() => {
    const { database, leases } = await openRepository();
    const exclusive = await leases.tryAcquireExclusive({ timeoutMs: 0 });
    expect(exclusive).toBeDefined();

    await expect(leases.acquireShared()).rejects.toBeInstanceOf(ProviderCliCacheOwnershipUnavailableError);
    expect(await database.leaseModes()).toEqual(['exclusive']);

    await exclusive!.release();
    await expect(leases.acquireShared()).resolves.toBeDefined();
    expect(await database.leaseModes()).toEqual(['shared']);
  });

  // risk: data loss — releasing one lease must not drop another owner's lease, and a repeat release is safe.
  it('releases only its exact lease and tolerates repeated release', async() => {
    const { database, leases } = await openRepository();
    const first = await leases.acquireShared();
    await leases.acquireShared();

    await first.release();
    await first.release();

    expect(await database.leaseModes()).toEqual(['shared']);
    await expect(leases.tryAcquireExclusive({ timeoutMs: 0 })).resolves.toBeUndefined();
  });

  // risk: data loss — a second cleanup must not take exclusive while one is already held.
  it('admits only one exclusive lease at a time', async() => {
    const { database, leases } = await openRepository();
    await leases.tryAcquireExclusive({ timeoutMs: 0 });

    await expect(leases.tryAcquireExclusive({ timeoutMs: 0 })).resolves.toBeUndefined();
    expect(await database.leaseModes()).toEqual(['exclusive']);
  });

  // risk: availability — waiting exclusive admission is unsupported and must be rejected, not silently accepted.
  it('rejects non-zero exclusive timeouts without touching the table', async() => {
    const { database, leases } = await openRepository();

    await expect(leases.tryAcquireExclusive({ timeoutMs: 50 })).rejects.toBeInstanceOf(RangeError);
    expect(await database.leaseModes()).toEqual([]);
  });
});
