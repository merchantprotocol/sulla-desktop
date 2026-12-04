// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import {
  BuildKitCacheRetentionAdapter,
  SULLA_MANAGED_BUILDKIT_CONTAINER,
  type BuildKitCacheRetentionOwnerApi,
  type BuildKitCachePruneRequest,
  type BuildKitCachePruneResult,
  type BuildKitCacheSnapshot,
} from './BuildKitCacheRetentionAdapter';
import type { RetentionAdapterContext } from './StorageRetentionAdapterPort';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const OLD = new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString();

const snapshot = (overrides: Partial<BuildKitCacheSnapshot['builder']> = {}): BuildKitCacheSnapshot => ({
  complete: true,
  observedAt: new Date(NOW).toISOString(),
  builder: {
    containerName: SULLA_MANAGED_BUILDKIT_CONTAINER,
    containerId: 'f'.repeat(64),
    driver: 'docker-container',
    managedBySulla: true,
    running: true,
    activeBuildCount: 0,
    usedBytes: 1000,
    recordsComplete: true,
    records: [{ id: 'cache-record-1', lastUsedAt: OLD, reclaimableBytes: 500, inUse: false }],
    ...overrides,
  },
});

const context = (overrides: Partial<RetentionAdapterContext['policy']> = {}): RetentionAdapterContext => ({
  policy: { automatic: true, maxAgeDays: 14, maxBytes: 400, ...overrides },
  pressureTier: 'normal',
  disk: { status: 'measured', totalBytes: 2000, freeBytes: 1000, usedPercent: 50 },
  deadlineAt: NOW + 60_000,
  signal: new AbortController().signal,
  maxCandidates: 1,
  cursor: null,
  cleanup: { inventory: async() => ({}) as never },
});

class FakeBuildKitOwner implements BuildKitCacheRetentionOwnerApi {
  current: BuildKitCacheSnapshot;
  readonly inspectManagedBuilder = vi.fn(async() => this.current);
  readonly pruneManagedBuilder = vi.fn(async(_request: BuildKitCachePruneRequest): Promise<BuildKitCachePruneResult> => ({ status: 'completed', removedBytes: 300, skippedCount: 0 }));

  constructor(initial: BuildKitCacheSnapshot) {
    this.current = initial;
  }
}

const adapter = (owner: BuildKitCacheRetentionOwnerApi) => new BuildKitCacheRetentionAdapter(owner, undefined, () => NOW, () => 'buildkit-plan');

describe('BuildKitCacheRetentionAdapter', () => {
  // risk: data-loss — only the allowlisted Sulla builder's old, unused cache
  // may be pruned; no default-builder or volume cleanup is permitted.
  it('uses the actual allowlisted builder and sends an age/size-bounded non-force request', async() => {
    const owner = new FakeBuildKitOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    expect(usage).toMatchObject({ status: 'measured', safelyReclaimableBytes: 500, usedBytes: 1000 });
    const plan = await cleanup.plan(context(), usage);

    expect(plan?.estimatedReclaimableBytes).toBe(500);
    await expect(cleanup.execute(plan!, context())).resolves.toMatchObject({ status: 'completed', removedBytes: 300 });
    expect(owner.pruneManagedBuilder).toHaveBeenCalledWith({
      containerName: SULLA_MANAGED_BUILDKIT_CONTAINER,
      expectedContainerId: 'f'.repeat(64),
      cacheRecordIds: ['cache-record-1'],
      unusedBefore: new Date(NOW - 14 * 24 * 60 * 60 * 1000).toISOString(),
      keepStorageBytes: 400,
      requireIdle: true,
      force: false,
    });
  });

  // risk: build availability — a new build between plan and execution must
  // block pruning; the owner API receives an idle recheck for the remaining race.
  it('rechecks idleness before prune and never substitutes another builder', async() => {
    const owner = new FakeBuildKitOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);
    owner.current = snapshot({ activeBuildCount: 1 });

    const receipt = await cleanup.execute(plan!, context());
    expect(receipt).toMatchObject({ status: 'blocked', blockerCodes: ['buildkit-builder-not-idle'] });
    expect(owner.pruneManagedBuilder).not.toHaveBeenCalled();

    owner.current = snapshot({ containerName: 'default', driver: 'docker', managedBySulla: false });
    const unknown = await cleanup.inspect(context());
    expect(unknown).toMatchObject({ status: 'unknown', blockers: ['buildkit-builder-not-allowlisted'] });
    await expect(cleanup.plan(context(), unknown)).resolves.toBeUndefined();
  });

  // risk: build availability — a cache record removed or replaced after the
  // preview must not cause a different record to be pruned in its place.
  it('does not retarget a stale cache-record plan', async() => {
    const owner = new FakeBuildKitOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);
    owner.current = snapshot({ records: [{ id: 'replacement-record', lastUsedAt: OLD, reclaimableBytes: 500, inUse: false }] });

    await expect(cleanup.execute(plan!, context())).resolves.toMatchObject({ status: 'blocked', blockerCodes: ['buildkit-cache-became-ineligible'] });
    expect(owner.pruneManagedBuilder).not.toHaveBeenCalled();
  });

  // risk: build availability — if a build starts after the adapter's last
  // inspection, the owner must block rather than executing a stale prune.
  it('preserves a synthetic check-to-prune race reported by the owner API', async() => {
    const owner = new FakeBuildKitOwner(snapshot());
    owner.pruneManagedBuilder.mockResolvedValue({ status: 'blocked', removedBytes: 0, skippedCount: 1, blockerCode: 'builder-became-busy' });
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);

    const receipt = await cleanup.execute(plan!, context());
    expect(receipt).toMatchObject({ status: 'blocked', blockerCodes: ['buildkit-owner-blocked'], skippedCount: 1 });
    expect(JSON.stringify(receipt)).not.toContain('f'.repeat(64));
  });

  // risk: build availability — cache age and the size budget are both required.
  it('does not plan a recent cache, an under-budget cache, or a missing size policy', async() => {
    const recent = new FakeBuildKitOwner(snapshot({ records: [{ id: 'recent', lastUsedAt: new Date(NOW).toISOString(), reclaimableBytes: 500, inUse: false }] }));
    const recentCleanup = adapter(recent);
    await expect(recentCleanup.plan(context(), await recentCleanup.inspect(context()))).resolves.toBeUndefined();

    const underBudget = new FakeBuildKitOwner(snapshot({ usedBytes: 300 }));
    const underBudgetCleanup = adapter(underBudget);
    await expect(underBudgetCleanup.plan(context(), await underBudgetCleanup.inspect(context()))).resolves.toBeUndefined();

    const noSize = context({ maxBytes: null });
    const noSizeCleanup = adapter(new FakeBuildKitOwner(snapshot()));
    await expect(noSizeCleanup.plan(noSize, await noSizeCleanup.inspect(noSize))).resolves.toBeUndefined();
  });
});
