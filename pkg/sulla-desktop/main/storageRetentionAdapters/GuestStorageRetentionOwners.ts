// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  BuildKitCacheRetentionAdapter,
  type BuildKitCachePruneRequest,
  type BuildKitCachePruneResult,
  type BuildKitCacheRetentionOwnerApi,
  type BuildKitCacheSnapshot,
} from './BuildKitCacheRetentionAdapter';
import { DockerImageRetentionAdapter, type DockerImageRetentionPins } from './DockerImageRetentionAdapter';
import type { StorageRetentionRuntime } from '@pkg/backend/sullaRuntime/StorageRetentionRuntime';
import {
  PackageManagerCacheRetentionAdapter,
  type PackageManagerCacheGcRequest,
  type PackageManagerCacheGcResult,
  type PackageManagerCacheRetentionOwnerApi,
  type PackageManagerCacheSnapshot,
} from './PackageManagerCacheRetentionAdapter';
import {
  GuestDockerImageRetentionOwner,
  type DockerImageRetentionPinSource,
  type DockerLogUsageStatus,
} from './GuestDockerImageRetentionOwner';

export interface StorageRetentionAdapters {
  dockerImages: DockerImageRetentionAdapter;
  buildkitCache: BuildKitCacheRetentionAdapter;
  packageManagerCache: PackageManagerCacheRetentionAdapter;
  dockerLogStatus: { inspect(): Promise<DockerLogUsageStatus> };
}

/** No current guest owner proves builder identity, active-build count, or exact safe GC. */
export class UnavailableBuildKitCacheRetentionOwner implements BuildKitCacheRetentionOwnerApi {
  static readonly missingPredicate = 'buildkit-managed-builder-identity-and-active-build-inventory-unavailable';

  constructor(private readonly now: () => number = Date.now) {}

  async inspectManagedBuilder(): Promise<BuildKitCacheSnapshot> {
    return {
      complete: false,
      observedAt: new Date(this.now()).toISOString(),
      blockers: [UnavailableBuildKitCacheRetentionOwner.missingPredicate],
    };
  }

  async pruneManagedBuilder(_request: BuildKitCachePruneRequest): Promise<BuildKitCachePruneResult> {
    return { status: 'blocked', removedBytes: 0, skippedCount: 1, blockerCode: UnavailableBuildKitCacheRetentionOwner.missingPredicate };
  }
}

/** No fixed shared cache keys, installer/job owner inventory, or native GC surface exists in this backend. */
export class UnavailablePackageManagerCacheRetentionOwner implements PackageManagerCacheRetentionOwnerApi {
  static readonly missingPredicate = 'shared-package-cache-location-and-active-installer-or-job-owner-inventory-unavailable';

  constructor(private readonly now: () => number = Date.now) {}

  async inspectSharedCaches(): Promise<PackageManagerCacheSnapshot> {
    return {
      complete: false,
      observedAt: new Date(this.now()).toISOString(),
      caches: [],
      blockers: [UnavailablePackageManagerCacheRetentionOwner.missingPredicate],
    };
  }

  async collectSharedCache(_request: PackageManagerCacheGcRequest): Promise<PackageManagerCacheGcResult> {
    return {
      status: 'blocked', removedBytes: 0, skippedCount: 1,
      blockerCode: UnavailablePackageManagerCacheRetentionOwner.missingPredicate,
    };
  }
}

/** Creates concrete adapters without starting a scheduler or touching Docker/cache state. */
export class StorageRetentionAdapterFactory {
  constructor(
    private readonly runtime: StorageRetentionRuntime,
    private readonly now: () => number = Date.now,
    private readonly newPlanId?: () => string,
  ) {}

  create(): StorageRetentionAdapters {
    const pinSource: DockerImageRetentionPinSource = { read: () => this.runtime.storageRetentionImagePinInventory() };
    const dockerOwner = new GuestDockerImageRetentionOwner(this.runtime, pinSource, this.now);
    return {
      dockerImages: new DockerImageRetentionAdapter(dockerOwner, undefined, this.now, this.newPlanId),
      buildkitCache: new BuildKitCacheRetentionAdapter(new UnavailableBuildKitCacheRetentionOwner(this.now), undefined, this.now, this.newPlanId),
      packageManagerCache: new PackageManagerCacheRetentionAdapter(new UnavailablePackageManagerCacheRetentionOwner(this.now), undefined, this.now, this.newPlanId),
      dockerLogStatus: { inspect: () => dockerOwner.inspectDockerLogUsage() },
    };
  }
}
