// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { ProviderCliCacheLeaseHandle, ProviderCliCacheLeaseRepository } from '@pkg/backend/ProviderCliCacheOwnership';
import { ProviderCliCacheOwnershipUnavailableError } from '@pkg/backend/ProviderCliCacheOwnership';
import type { PostgresClient } from '@pkg/agent/database/PostgresClient';

/**
 * Postgres-backed process-shared lease registry.
 *
 * Admission is serialized at READ COMMITTED with the same transaction advisory
 * lock. Shared admission waits, then reads exclusives from a fresh statement
 * snapshot. Exclusive admission accepts only timeoutMs: 0 and uses
 * pg_try_advisory_xact_lock; lock contention returns no handle and writes no
 * row. A later independent admission may succeed, but this failed call cannot
 * commit an exclusive after returning undefined.
 *
 * Rows intentionally have no expiry and contain only lease_id and lease_mode,
 * not process/owner/operation identity or a heartbeat. A crash record is
 * therefore visible but not self-attributing. Recovery must independently
 * prove the owning process is stopped and its protected work complete, then
 * remove only the exact lease_id; if that correlation/proof is unavailable,
 * leave the row in place and keep cleanup unavailable. Automatic expiry or
 * pruning is unsafe.
 */
export class PostgresProviderCliCacheLeaseRepository implements ProviderCliCacheLeaseRepository {
  readonly guarantees: { crossProcess: true; crashVisible: true } = { crossProcess: true, crashVisible: true };

  private static readonly ADVISORY_LOCK_CLASS = 1_398_030_412;
  private static readonly ADVISORY_LOCK_OBJECT = 4_409_929;

  constructor(private readonly database: Pick<PostgresClient, 'transaction'>) {}

  async acquireShared(): Promise<ProviderCliCacheLeaseHandle> {
    const leaseId = randomUUID();

    await this.database.transaction(async(client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
        PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_CLASS,
        PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_OBJECT,
      ]);
      // This next statement gets a fresh READ COMMITTED snapshot after any
      // lock wait, so a committed exclusive admission cannot be missed.
      const exclusive = await client.query('SELECT EXISTS (SELECT 1 FROM provider_cli_cache_leases WHERE lease_mode = $1) AS active', ['exclusive']);
      if (exclusive.rows[0]?.active !== false) {
        throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable');
      }
      await client.query('INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ($1, $2)', [leaseId, 'shared']);
    });

    return new PostgresProviderCliCacheLeaseHandle(
      this.database,
      leaseId,
      PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_CLASS,
      PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_OBJECT,
    );
  }

  async tryAcquireExclusive(options: { timeoutMs: number }): Promise<ProviderCliCacheLeaseHandle | undefined> {
    if (options.timeoutMs !== 0) {
      throw new RangeError('Provider CLI cache exclusive acquisition only supports timeoutMs: 0.');
    }

    const leaseId = randomUUID();
    const acquired = await this.database.transaction(async(client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      // Lock admission is strictly no-wait. Client checkout/connect remains
      // governed by PostgresClient's bounded connection-acquisition policy.
      const lock = await client.query('SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS acquired', [
        PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_CLASS,
        PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_OBJECT,
      ]);
      if (lock.rows[0]?.acquired !== true) return false;

      const holders = await client.query('SELECT EXISTS (SELECT 1 FROM provider_cli_cache_leases) AS active');
      if (holders.rows[0]?.active !== false) return false;

      await client.query('INSERT INTO provider_cli_cache_leases (lease_id, lease_mode) VALUES ($1, $2)', [leaseId, 'exclusive']);
      return true;
    });

    return acquired
      ? new PostgresProviderCliCacheLeaseHandle(
        this.database,
        leaseId,
        PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_CLASS,
        PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_OBJECT,
      )
      : undefined;
  }
}

/** Deletes only the exact lease identity; repeated release calls are safe. */
class PostgresProviderCliCacheLeaseHandle implements ProviderCliCacheLeaseHandle {
  private releaseCompletion?: Promise<void>;

  constructor(
    private readonly database: Pick<PostgresClient, 'transaction'>,
    private readonly leaseId: string,
    private readonly advisoryLockClass: number,
    private readonly advisoryLockObject: number,
  ) {}

  release(): Promise<void> {
    if (!this.releaseCompletion) {
      this.releaseCompletion = this.deleteExactLease().catch((error: unknown) => {
        this.releaseCompletion = undefined;
        throw error;
      });
    }
    return this.releaseCompletion;
  }

  private async deleteExactLease(): Promise<void> {
    await this.database.transaction(async(client) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [
        this.advisoryLockClass,
        this.advisoryLockObject,
      ]);
      await client.query('DELETE FROM provider_cli_cache_leases WHERE lease_id = $1', [this.leaseId]);
    });
  }
}
