// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '@pkg/agent/database/PostgresClient';
import { ProviderCliLaunchFence, ProviderCliLiveSnapshotRegistry, type ProviderCliLaunchFenceLogger } from '@pkg/backend/ProviderCliCacheLiveOwners';
import { ProviderCliCacheOwnerResolver, ProviderCliCacheOwnership } from '@pkg/backend/ProviderCliCacheOwnership';
import {
  ProviderCliVersionPruner,
  type ProviderCliPinnedVersionSource,
  type ProviderCliPruneMutationGuard,
  type ProviderCliReleaseComparator,
  type ProviderCliSelectionSource,
  type ProviderCliVersionDirectory,
} from '@pkg/backend/ProviderCliVersionPruner';

import { ProviderCliCacheOwnerInventoryService } from './ProviderCliCacheOwnerInventoryService';
import { ProviderCliLiveSnapshotMutationGuard } from './ProviderCliLiveSnapshotMutationGuard';
import { ProviderCliCacheDurableJobInventoryRepository } from './repositories/ProviderCliCacheDurableJobInventoryRepository';
import { PostgresProviderCliCacheLeaseRepository, ProviderCliCacheLeaseOwner } from './repositories/ProviderCliCacheLeaseRepository';

export interface ProviderCliCacheRuntimeLogger extends ProviderCliLaunchFenceLogger {
  info(message: string): void;
}

/** The pruner dependencies that differ between the scheduled task and the post-install prune. */
export interface ProviderCliPrunerParts {
  selections: ProviderCliSelectionSource;
  directory: ProviderCliVersionDirectory;
  isNewer: ProviderCliReleaseComparator;
  pins: ProviderCliPinnedVersionSource;
  mutationGuard: ProviderCliPruneMutationGuard;
}

/**
 * One owner per Desktop process for the provider CLI cache fence: the lease
 * repository (with this session's identity), the live snapshot registry and
 * the ownership resolver. Launches, installs and both prune paths share it,
 * so a pruner only ever deletes versions no lease, job or live container owns.
 * Leases from previous sessions are removed the first time the fence is used.
 */
export class ProviderCliCacheRuntime {
  readonly liveSnapshots = new ProviderCliLiveSnapshotRegistry();
  readonly fence: ProviderCliLaunchFence;
  private ownershipPromise?: Promise<ProviderCliCacheOwnership>;

  constructor(
    private readonly database: () => Promise<Pick<PostgresClient, 'transaction'>>,
    private readonly logger: ProviderCliCacheRuntimeLogger,
    private readonly owner = new ProviderCliCacheLeaseOwner(),
  ) {
    this.fence = new ProviderCliLaunchFence(() => this.ownership(), logger);
  }

  ownership(): Promise<ProviderCliCacheOwnership> {
    if (!this.ownershipPromise) {
      this.ownershipPromise = this.createOwnership();
      this.ownershipPromise.catch(() => { this.ownershipPromise = undefined });
    }
    return this.ownershipPromise;
  }

  /** A pruner wired with the shared ownership fence and a final per-delete guard (live snapshots, then `parts.mutationGuard`). */
  async createPruner(parts: ProviderCliPrunerParts): Promise<ProviderCliVersionPruner> {
    let ownership: ProviderCliCacheOwnership | undefined;
    try {
      ownership = await this.ownership();
    } catch (error) {
      // Without ownership the pruner retains everything and the task reports blocked.
      this.logger.warn(`[provider-cli] CLI cache ownership unavailable: ${ error instanceof Error ? error.message : String(error) }`);
    }
    // A launch that registers after owners were resolved still blocks its versions' delete.
    const mutationGuard = new ProviderCliLiveSnapshotMutationGuard(this.liveSnapshots, parts.mutationGuard);
    return new ProviderCliVersionPruner({ ...parts, ownership, mutationGuard });
  }

  private async createOwnership(): Promise<ProviderCliCacheOwnership> {
    const database = await this.database();
    const leases = new PostgresProviderCliCacheLeaseRepository(database, this.owner);
    try {
      const removed = await leases.recoverPreviousSessions();
      if (removed > 0) this.logger.info(`[provider-cli] Removed ${ removed } CLI cache lease(s) left by a previous session.`);
    } catch (error) {
      // Admission removes foreign-session rows again under its lock.
      this.logger.warn(`[provider-cli] CLI cache lease recovery failed: ${ error instanceof Error ? error.message : String(error) }`);
    }
    const inventory = new ProviderCliCacheOwnerInventoryService(new ProviderCliCacheDurableJobInventoryRepository(database), this.liveSnapshots);
    return new ProviderCliCacheOwnership(leases, new ProviderCliCacheOwnerResolver(inventory));
  }
}

/** Process-wide instance; all state lives inside it. */
export const providerCliCacheRuntime = new ProviderCliCacheRuntime(
  async() => (await import('@pkg/agent/database/PostgresClient')).postgresClient,
  console,
);
