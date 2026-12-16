// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { PoolClient } from 'pg';

import type { ProviderCliCacheLeaseHandle, ProviderCliCacheLeaseRepository } from '@pkg/backend/ProviderCliCacheOwnership';
import { ProviderCliCacheOwnershipUnavailableError } from '@pkg/backend/ProviderCliCacheOwnership';
import type { PostgresClient, PostgresTransactionOptions } from '@pkg/agent/database/PostgresClient';

/** Who wrote a lease row: one session id per Desktop process start, plus its pid. */
export class ProviderCliCacheLeaseOwner {
  constructor(readonly sessionId: string = randomUUID(), readonly pid: number = process.pid) {
    if (!sessionId) throw new RangeError('Provider CLI cache lease owner needs a session id.');
  }
}

type LeaseDatabase = Pick<PostgresClient, 'transaction'>;

/**
 * Postgres-backed lease registry for the versioned provider CLI cache.
 *
 * Every row records its owner session, pid and creation time. Sulla Desktop
 * runs as a single instance (Electron single-instance lock), so a row from any
 * other session belongs to a process that is gone: `recoverPreviousSessions`
 * removes them at startup, and both admission paths remove them again under
 * the advisory lock. A crash during an exclusive prune therefore never blocks
 * a later launch, and a crashed launch never blocks pruning for good.
 *
 * Within this session the repository remembers which lease ids still have a
 * live in-memory handle. A row of this session with no such handle is left by
 * a release whose delete failed (database blip, pool exhausted); both
 * admission paths purge those under the lock, so a failed release of a
 * prune's exclusive lease delays at most the next launch's admission attempt,
 * never the rest of the session. A failed release also retries in the
 * background.
 *
 * Admission is serialized with one transaction advisory lock at READ
 * COMMITTED (set on BEGIN). Shared admission waits for the lock, then reads
 * exclusives from a fresh statement snapshot. Exclusive admission accepts only
 * timeoutMs: 0 and uses pg_try_advisory_xact_lock; contention returns no handle
 * and writes no row.
 */
export class PostgresProviderCliCacheLeaseRepository implements ProviderCliCacheLeaseRepository {
  readonly guarantees: { crossProcess: true; crashVisible: true } = { crossProcess: true, crashVisible: true };

  private static readonly ADVISORY_LOCK_CLASS = 1_398_030_412;
  private static readonly ADVISORY_LOCK_OBJECT = 4_409_929;
  private static readonly TRANSACTION: PostgresTransactionOptions = { isolation: 'READ COMMITTED' };

  /** Lease ids of this session whose handle has not been released yet. */
  private readonly held = new Set<string>();

  constructor(
    private readonly database: LeaseDatabase,
    private readonly owner: ProviderCliCacheLeaseOwner,
    private readonly releaseRetry: ProviderCliCacheLeaseReleaseRetry = new ProviderCliCacheLeaseReleaseRetry(),
  ) {}

  /** Removes every lease a previous Desktop session left behind; returns how many. */
  async recoverPreviousSessions(): Promise<number> {
    return await this.database.transaction(async(client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', this.lockKey());
      const removed = await client.query(
        'DELETE FROM provider_cli_cache_leases WHERE owner_session_id IS DISTINCT FROM $1',
        [this.owner.sessionId],
      );
      return removed.rowCount ?? 0;
    }, PostgresProviderCliCacheLeaseRepository.TRANSACTION);
  }

  async acquireShared(): Promise<ProviderCliCacheLeaseHandle> {
    const leaseId = randomUUID();
    // Marked held before the insert commits so a concurrent purge never removes it.
    this.held.add(leaseId);

    try {
      await this.database.transaction(async(client) => {
        await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', this.lockKey());
        await this.removeForeignSessions(client);
        await this.removeUnheldOwnRows(client);
        // This statement gets a fresh READ COMMITTED snapshot after any lock
        // wait, so a committed exclusive admission of this session is seen.
        const exclusive = await client.query('SELECT EXISTS (SELECT 1 FROM provider_cli_cache_leases WHERE lease_mode = $1) AS active', ['exclusive']);
        if (exclusive.rows[0]?.active !== false) {
          throw new ProviderCliCacheOwnershipUnavailableError('cross-process-lease-unavailable');
        }
        await this.insert(client, leaseId, 'shared');
      }, PostgresProviderCliCacheLeaseRepository.TRANSACTION);
    } catch (error) {
      this.held.delete(leaseId);
      throw error;
    }

    return this.handle(leaseId);
  }

  async tryAcquireExclusive(options: { timeoutMs: number }): Promise<ProviderCliCacheLeaseHandle | undefined> {
    if (options.timeoutMs !== 0) {
      throw new RangeError('Provider CLI cache exclusive acquisition only supports timeoutMs: 0.');
    }

    const leaseId = randomUUID();
    this.held.add(leaseId);
    let acquired = false;
    try {
      acquired = await this.database.transaction(async(client) => {
        // Lock admission is strictly no-wait. Client checkout/connect remains
        // governed by PostgresClient's bounded connection-acquisition policy.
        const lock = await client.query('SELECT pg_try_advisory_xact_lock($1::integer, $2::integer) AS acquired', this.lockKey());
        if (lock.rows[0]?.acquired !== true) return false;
        await this.removeForeignSessions(client);
        // The start of every prune also clears this session's own leftovers.
        await this.removeUnheldOwnRows(client);

        const holders = await client.query('SELECT EXISTS (SELECT 1 FROM provider_cli_cache_leases) AS active');
        if (holders.rows[0]?.active !== false) return false;

        await this.insert(client, leaseId, 'exclusive');
        return true;
      }, PostgresProviderCliCacheLeaseRepository.TRANSACTION);
    } finally {
      if (!acquired) this.held.delete(leaseId);
    }

    return acquired ? this.handle(leaseId) : undefined;
  }

  private handle(leaseId: string): ProviderCliCacheLeaseHandle {
    return new PostgresProviderCliCacheLeaseHandle(this.database, leaseId, this.lockKey(), () => this.held.delete(leaseId), this.releaseRetry);
  }

  /** Rows of this session whose handle was released (or never returned) are leftovers. */
  private async removeUnheldOwnRows(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(
      'DELETE FROM provider_cli_cache_leases WHERE owner_session_id = $1 AND NOT (lease_id = ANY($2::uuid[]))',
      [this.owner.sessionId, [...this.held]],
    );
  }

  private async removeForeignSessions(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query('DELETE FROM provider_cli_cache_leases WHERE owner_session_id IS DISTINCT FROM $1', [this.owner.sessionId]);
  }

  private async insert(client: Pick<PoolClient, 'query'>, leaseId: string, mode: 'shared' | 'exclusive'): Promise<void> {
    await client.query(
      'INSERT INTO provider_cli_cache_leases (lease_id, lease_mode, owner_session_id, owner_pid) VALUES ($1, $2, $3, $4)',
      [leaseId, mode, this.owner.sessionId, this.owner.pid],
    );
  }

  private lockKey(): [number, number] {
    return [PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_CLASS, PostgresProviderCliCacheLeaseRepository.ADVISORY_LOCK_OBJECT];
  }
}

/** Retries a failed lease delete in the background with a short, finite schedule. */
export class ProviderCliCacheLeaseReleaseRetry {
  static readonly DELAYS_MS: readonly number[] = [1_000, 5_000, 30_000];

  constructor(private readonly delays: readonly number[] = ProviderCliCacheLeaseReleaseRetry.DELAYS_MS) {}

  schedule(remove: () => Promise<void>, attempt = 0): void {
    if (attempt >= this.delays.length) return;
    const timer = setTimeout(() => {
      remove().catch(() => this.schedule(remove, attempt + 1));
    }, this.delays[attempt]);
    (timer as { unref?: () => void }).unref?.();
  }
}

/**
 * Deletes only the exact lease identity; repeated release calls are safe. The
 * session stops treating the lease as held as soon as release is requested, so
 * a failed delete is purged by the next admission and retried in background.
 */
class PostgresProviderCliCacheLeaseHandle implements ProviderCliCacheLeaseHandle {
  private releaseCompletion?: Promise<void>;

  constructor(
    private readonly database: LeaseDatabase,
    private readonly leaseId: string,
    private readonly lockKey: [number, number],
    private readonly onReleaseRequested: () => void,
    private readonly retry: ProviderCliCacheLeaseReleaseRetry,
  ) {}

  release(): Promise<void> {
    if (!this.releaseCompletion) {
      this.onReleaseRequested();
      this.releaseCompletion = this.deleteExactLease().catch((error: unknown) => {
        this.releaseCompletion = undefined;
        this.retry.schedule(() => this.deleteExactLease());
        throw error;
      });
    }
    return this.releaseCompletion;
  }

  private async deleteExactLease(): Promise<void> {
    await this.database.transaction(async(client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', this.lockKey);
      await client.query('DELETE FROM provider_cli_cache_leases WHERE lease_id = $1', [this.leaseId]);
    }, { isolation: 'READ COMMITTED' });
  }
}
