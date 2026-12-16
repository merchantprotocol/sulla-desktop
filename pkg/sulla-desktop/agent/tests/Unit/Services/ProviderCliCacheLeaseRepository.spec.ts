// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { up as createProviderCliCacheLeases } from '../../../database/migrations/0192_create_provider_cli_cache_leases';
import { up as addProviderCliCacheLeaseOwners } from '../../../database/migrations/0193_provider_cli_cache_lease_owners';
import { PostgresTransactionMode } from '../../../database/PostgresClient';
import { ProviderCliCacheOwnershipUnavailableError } from '@pkg/backend/ProviderCliCacheOwnership';
import { PostgresProviderCliCacheLeaseRepository, ProviderCliCacheLeaseOwner } from '@pkg/main/vmStorageRetention/repositories/ProviderCliCacheLeaseRepository';

/** PostgresClient.transaction backed by an embedded Postgres, so the real SQL runs. */
class EmbeddedTransactionDatabase {
  constructor(private readonly database: PGlite) {}

  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.database.transaction(async(transaction) => {
      const client = { query: (sql: string, params: unknown[] = []) => transaction.query(sql, params) };
      return await callback(client as unknown as PoolClient);
    });
  }

  async owners(): Promise<Array<{ lease_mode: string; owner_session_id: string | null; owner_pid: number | null; has_created_at: boolean }>> {
    const rows = await this.database.query<{ lease_mode: string; owner_session_id: string | null; owner_pid: number | null; has_created_at: boolean }>(
      'SELECT lease_mode, owner_session_id, owner_pid, created_at IS NOT NULL AS has_created_at FROM provider_cli_cache_leases ORDER BY lease_mode, owner_session_id');
    return rows.rows;
  }

  /** A row a crashed earlier Desktop session left behind. */
  async insertForeign(mode: 'shared' | 'exclusive', sessionId: string | null): Promise<void> {
    await this.database.query('INSERT INTO provider_cli_cache_leases (lease_id, lease_mode, owner_session_id, owner_pid) VALUES (gen_random_uuid(), $1, $2, 4242)', [mode, sessionId]);
  }

  async leaseModes(): Promise<string[]> {
    const rows = await this.database.query<{ lease_mode: string }>('SELECT lease_mode FROM provider_cli_cache_leases ORDER BY lease_mode');
    return rows.rows.map(row => row.lease_mode);
  }
}

// One embedded Postgres per file (startup is the slow part); every test starts from an empty table.
let shared: { embedded: PGlite; database: EmbeddedTransactionDatabase } | undefined;

async function openRepository(sessionId = 'session-current'): Promise<{ database: EmbeddedTransactionDatabase; leases: PostgresProviderCliCacheLeaseRepository; embedded: PGlite }> {
  if (!shared) {
    const embedded = new PGlite();
    const database = new EmbeddedTransactionDatabase(embedded);
    await database.transaction(createProviderCliCacheLeases);
    await database.transaction(addProviderCliCacheLeaseOwners);
    shared = { embedded, database };
  }
  await shared.embedded.query('DELETE FROM provider_cli_cache_leases');
  return { ...shared, leases: new PostgresProviderCliCacheLeaseRepository(shared.database, new ProviderCliCacheLeaseOwner(sessionId, 1234)) };
}

afterAll(async() => {
  await shared?.embedded.close();
  shared = undefined;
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

  // risk: availability — a crash during an exclusive prune must never block later launches.
  it('admits a launch even when a previous session crashed holding the exclusive lease', async() => {
    const { database, leases } = await openRepository();
    await database.insertForeign('exclusive', 'session-crashed');

    const shared = await leases.acquireShared();
    expect(shared).toBeDefined();
    expect(await database.leaseModes()).toEqual(['shared']);
  });

  // risk: storage growth — a launch that crashed holding a shared lease must not block pruning forever.
  it('lets cleanup proceed past shared leases left by a previous session, including pre-owner rows', async() => {
    const { database, leases } = await openRepository();
    await database.insertForeign('shared', 'session-crashed');
    await database.insertForeign('shared', null);

    const exclusive = await leases.tryAcquireExclusive({ timeoutMs: 0 });
    expect(exclusive).toBeDefined();
    expect(await database.leaseModes()).toEqual(['exclusive']);
  });

  // risk: data loss — startup recovery removes only other sessions' rows, never this session's live leases.
  it('recovers previous-session rows at startup and keeps this session\'s leases with owner identity', async() => {
    const { database, leases } = await openRepository();
    await leases.acquireShared();
    await database.insertForeign('exclusive', 'session-crashed');
    await database.insertForeign('shared', null);

    await expect(leases.recoverPreviousSessions()).resolves.toBe(2);
    expect(await database.owners()).toEqual([{ lease_mode: 'shared', owner_session_id: 'session-current', owner_pid: 1234, has_created_at: true }]);
  });

  // risk: data loss — this session's own exclusive (an in-flight prune) still fences launches.
  it('still refuses a launch while this session holds the exclusive lease', async() => {
    const { leases } = await openRepository();
    const exclusive = await leases.tryAcquireExclusive({ timeoutMs: 0 });
    await expect(leases.acquireShared()).rejects.toBeInstanceOf(ProviderCliCacheOwnershipUnavailableError);
    await exclusive!.release();
    await expect(leases.acquireShared()).resolves.toBeDefined();
  });
});

describe('PostgresTransactionMode', () => {
  // risk: data accuracy — isolation must be set on BEGIN; SET TRANSACTION after the timeout query errors.
  it('sets isolation on BEGIN so a statement-timeout query can run first', async() => {
    const { embedded } = await openRepository();

    await embedded.exec(PostgresTransactionMode.beginStatement({ isolation: 'REPEATABLE READ', readOnly: true }));
    await embedded.query("SELECT set_config('statement_timeout', '2000ms', true)");
    const mode = await embedded.query<{ iso: string; ro: string }>("SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro");
    expect(mode.rows[0]).toEqual({ iso: 'repeatable read', ro: 'on' });
    await embedded.exec('ROLLBACK');

    // The old pattern (BEGIN, timeout query, then SET TRANSACTION) is what failed in production.
    await embedded.exec('BEGIN');
    await embedded.query("SELECT set_config('statement_timeout', '2000ms', true)");
    await expect(embedded.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')).rejects.toThrow(/before any query/);
    await embedded.exec('ROLLBACK');

    expect(PostgresTransactionMode.beginStatement()).toBe('BEGIN');
    expect(() => PostgresTransactionMode.beginStatement({ isolation: 'READ UNCOMMITTED; DROP TABLE x' as never })).toThrow(RangeError);
  });
});
