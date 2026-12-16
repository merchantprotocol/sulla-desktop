// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderCliLiveSnapshotRegistry } from '@pkg/backend/ProviderCliCacheLiveOwners';
import { ProviderCliSnapshotPins } from '@pkg/backend/ProviderCliCacheOwnership';
import type { ProviderCliPruneMutationGuard } from '@pkg/backend/ProviderCliVersionPruner';
import type { VersionedProviderCliId } from '@pkg/shared/providerCliSelection';

/**
 * Final in-process check before each CLI version delete: refuses when a live
 * launch or recovery registered after the prune resolved its owners pins that
 * provider+version (or holds a snapshot that cannot be parsed). Only when the
 * live inventory clears the version is the wrapped guard consulted.
 */
export class ProviderCliLiveSnapshotMutationGuard implements ProviderCliPruneMutationGuard {
  constructor(
    private readonly live: Pick<ProviderCliLiveSnapshotRegistry, 'inventory'>,
    private readonly next: ProviderCliPruneMutationGuard,
    private readonly snapshotPins: ProviderCliSnapshotPins = new ProviderCliSnapshotPins(),
  ) {}

  async assertMutationAllowed(context: { provider: VersionedProviderCliId; root: string; versions: readonly string[] }): Promise<boolean> {
    if (this.pinnedByLiveOwner(context.provider, context.versions)) return false;
    return await this.next.assertMutationAllowed(context) === true;
  }

  private pinnedByLiveOwner(provider: VersionedProviderCliId, versions: readonly string[]): boolean {
    const inventory = this.live.inventory();
    if (inventory.authoritative !== true) return true;
    for (const snapshot of inventory.snapshots) {
      const pins = this.snapshotPins.pinnedVersionsFrom(snapshot);
      if (!pins) return true;
      if (pins.some(pin => pin.provider === provider && versions.includes(pin.version))) return true;
    }
    return false;
  }
}
