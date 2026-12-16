// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ProviderCliCacheConsumerInventory,
  ProviderCliCacheJobInventory,
  ProviderCliCacheOwnerSource,
} from '@pkg/backend/ProviderCliCacheOwnership';
import type { ProviderCliLiveSnapshotRegistry } from '@pkg/backend/ProviderCliCacheLiveOwners';
import { PROVIDER_CLI_IDS } from '@pkg/shared/providerCliSelection';

import type { ProviderCliCacheDurableJobInventoryRepository } from './repositories/ProviderCliCacheDurableJobInventoryRepository';

/**
 * Bridges the owners of provider CLI versions into the cache-owner contract:
 * - durable jobs (running, parked and reopenable tasks) come from the job
 *   registry tables;
 * - root-chat resumes and crash-recovering root containers come from the
 *   in-process live registry every container launch and recovery joins.
 * A job task saved without a providerCliSnapshot launches with the image's
 * built-in CLIs (providerCliContainerSettings(undefined) binds nothing), so it
 * is reported as an all-image-default snapshot instead of blocking cleanup.
 */
export class ProviderCliCacheOwnerInventoryService implements ProviderCliCacheOwnerSource {
  constructor(
    private readonly jobs: Pick<ProviderCliCacheDurableJobInventoryRepository, 'read'>,
    private readonly live: Pick<ProviderCliLiveSnapshotRegistry, 'inventory'>,
  ) {}

  async durableJobs(): Promise<ProviderCliCacheJobInventory> {
    const inventory = await this.jobs.read();
    if (!inventory.authoritative) return inventory;
    return {
      authoritative: true,
      jobs: inventory.jobs.map(job => ({
        ...job,
        tasks: job.tasks.map(task => task.providerCliSnapshot === null || task.providerCliSnapshot === undefined
          ? { ...task, providerCliSnapshot: this.imageDefaultSnapshot() }
          : task),
      })),
    };
  }

  async nonDelegatedResumeSnapshots(): Promise<ProviderCliCacheConsumerInventory> {
    return this.live.inventory();
  }

  async crashRecoverableRootContainers(): Promise<ProviderCliCacheConsumerInventory> {
    // Recovery holds the vanished root's snapshot in the same live registry
    // until its replacement container exists; existing containers are also
    // protected by the janitor's mount re-check.
    return this.live.inventory();
  }

  private imageDefaultSnapshot(): Record<string, { mode: 'image-default' }> {
    return Object.fromEntries(PROVIDER_CLI_IDS.map(provider => [provider, { mode: 'image-default' as const }]));
  }
}
