// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ProviderCliCacheConsumerInventory,
  ProviderCliCacheJobInventory,
  ProviderCliCacheOwnerSource,
} from '@pkg/backend/ProviderCliCacheOwnership';
import type { ProviderCliCacheDurableJobInventoryRepository } from './repositories/ProviderCliCacheDurableJobInventoryRepository';

/**
 * Bridges durable job storage into the cache-owner contract. Resume and
 * crash-recoverable root inventories deliberately remain unavailable until
 * the application has a durable, complete, identity-preserving source for
 * them; an empty list is not evidence that no owner exists.
 */
export class ProviderCliCacheOwnerInventoryService implements ProviderCliCacheOwnerSource {
  constructor(private readonly jobs: Pick<ProviderCliCacheDurableJobInventoryRepository, 'read'>) {}

  async durableJobs(): Promise<ProviderCliCacheJobInventory> {
    return await this.jobs.read();
  }

  async nonDelegatedResumeSnapshots(): Promise<ProviderCliCacheConsumerInventory> {
    // Integration requirement: provide a bounded authoritative inventory of
    // every persisted nondelegated/root-chat resume and its exact CLI snapshot.
    return { authoritative: false };
  }

  async crashRecoverableRootContainers(): Promise<ProviderCliCacheConsumerInventory> {
    // Integration requirement: provide a bounded authoritative inventory of
    // restartable root containers and their durable mount snapshots. Do not
    // infer this from a process-local registry or a timeout-based stale test.
    return { authoritative: false };
  }
}
