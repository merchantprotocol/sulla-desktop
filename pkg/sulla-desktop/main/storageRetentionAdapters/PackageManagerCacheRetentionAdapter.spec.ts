// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import {
  PackageManagerCacheRetentionAdapter,
  type PackageManagerCacheGcRequest,
  type PackageManagerCacheGcResult,
  type PackageManagerCacheRetentionOwnerApi,
  type PackageManagerCacheSnapshot,
  type SharedPackageCacheSnapshot,
} from './PackageManagerCacheRetentionAdapter';
import type { RetentionAdapterContext } from './StorageRetentionAdapterPort';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const OLD = new Date(NOW - 45 * 24 * 60 * 60 * 1000).toISOString();

const cache = (overrides: Partial<SharedPackageCacheSnapshot> = {}): SharedPackageCacheSnapshot => ({
  cacheKey: 'shared-yarn',
  manager: 'yarn',
  managedBySulla: true,
  nativeGcAvailable: true,
  generation: 'yarn-cache-generation-1',
  usedBytes: 600,
  reclaimableBytes: 350,
  lastUsedAt: OLD,
  jobInventoryComplete: true,
  protectedJobCount: 0,
  installerInventoryComplete: true,
  activeInstallerCount: 0,
  ...overrides,
});

const snapshot = (caches: readonly SharedPackageCacheSnapshot[] = [cache()], complete = true): PackageManagerCacheSnapshot => ({
  complete,
  observedAt: new Date(NOW).toISOString(),
  caches,
});

const context = (overrides: Partial<RetentionAdapterContext['policy']> = {}): RetentionAdapterContext => ({
  policy: { automatic: true, maxAgeDays: 30, maxBytes: 100, ...overrides },
  pressureTier: 'normal',
  disk: { status: 'measured', totalBytes: 2000, freeBytes: 1000, usedPercent: 50 },
  deadlineAt: NOW + 60_000,
  signal: new AbortController().signal,
  maxCandidates: 1,
  cursor: null,
  cleanup: { inventory: async() => ({}) as never },
});

class FakePackageCacheOwner implements PackageManagerCacheRetentionOwnerApi {
  current: PackageManagerCacheSnapshot;
  readonly inspectSharedCaches = vi.fn(async() => this.current);
  readonly collectSharedCache = vi.fn(async(_request: PackageManagerCacheGcRequest): Promise<PackageManagerCacheGcResult> => ({
    status: 'completed', removedBytes: 250, skippedCount: 0,
  }));

  constructor(initial: PackageManagerCacheSnapshot) {
    this.current = initial;
  }
}

const adapter = (owner: PackageManagerCacheRetentionOwnerApi) => new PackageManagerCacheRetentionAdapter(owner, undefined, () => NOW, () => 'package-cache-plan');

describe('PackageManagerCacheRetentionAdapter', () => {
  // risk: build availability — a shared cache is only collected through its
  // owning manager when the complete job and installer inventories are idle.
  it('plans a proven shared cache and requests native manager GC without paths', async() => {
    const owner = new FakePackageCacheOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    expect(usage).toMatchObject({ status: 'measured', safelyReclaimableBytes: 350, usedBytes: 600 });
    const plan = await cleanup.plan(context(), usage);

    expect(plan?.estimatedReclaimableBytes).toBe(350);
    await expect(cleanup.execute(plan!, context())).resolves.toMatchObject({ status: 'completed', removedBytes: 250 });
    expect(owner.collectSharedCache).toHaveBeenCalledWith({
      cacheKey: 'shared-yarn',
      expectedGeneration: 'yarn-cache-generation-1',
      unusedBefore: new Date(NOW - 30 * 24 * 60 * 60 * 1000).toISOString(),
      targetBytes: 100,
      requireNoProtectedOwners: true,
      requireNoActiveInstallers: true,
      managerNativeGc: true,
      force: false,
    });
    expect(JSON.stringify(owner.collectSharedCache.mock.calls[0]?.[0])).not.toContain('/');
  });

  // risk: build availability — queued/parked/paused jobs and recovery owners
  // can appear after planning and must block cache GC before the native call.
  it.each([
    ['protected job', { protectedJobCount: 1 }],
    ['active installer', { activeInstallerCount: 1 }],
  ])('blocks a synthetic %s race after planning', async(_name, changed) => {
    const owner = new FakePackageCacheOwner(snapshot());
    const cleanup = adapter(owner);
    const usage = await cleanup.inspect(context());
    const plan = await cleanup.plan(context(), usage);
    owner.current = snapshot([cache(changed)]);

    const receipt = await cleanup.execute(plan!, context());
    expect(receipt).toMatchObject({ status: 'blocked', skippedCount: 1 });
    expect(owner.collectSharedCache).not.toHaveBeenCalled();
  });

  // risk: build availability — an incomplete owner inventory must not be
  // interpreted as an idle package store.
  it('fails closed on incomplete inventory and excludes unmanaged cache targets', async() => {
    const incomplete = new FakePackageCacheOwner(snapshot([cache({ jobInventoryComplete: false })]));
    const incompleteCleanup = adapter(incomplete);
    const incompleteUsage = await incompleteCleanup.inspect(context());
    expect(incompleteUsage).toMatchObject({ status: 'unknown', safelyReclaimableBytes: null });
    await expect(incompleteCleanup.plan(context(), incompleteUsage)).resolves.toBeUndefined();

    const unmanaged = new FakePackageCacheOwner(snapshot([cache({ managedBySulla: false })]));
    const unmanagedCleanup = adapter(unmanaged);
    const usage = await unmanagedCleanup.inspect(context());
    expect(usage).toMatchObject({ status: 'measured', usedBytes: 600, safelyReclaimableBytes: 0, protectedBytes: 600, blockers: ['package-cache-unmanaged'] });
    await expect(unmanagedCleanup.plan(context(), usage)).resolves.toBeUndefined();
  });

  // risk: build availability — cache cleanup needs both an age threshold and
  // a size budget, and only bytes the manager proves reclaimable are counted.
  it('does not plan recent, under-budget, zero-reclaimable, or unbounded caches', async() => {
    const recent = new FakePackageCacheOwner(snapshot([cache({ lastUsedAt: new Date(NOW).toISOString() })]));
    const recentCleanup = adapter(recent);
    await expect(recentCleanup.plan(context(), await recentCleanup.inspect(context()))).resolves.toBeUndefined();

    const underBudget = new FakePackageCacheOwner(snapshot([cache({ usedBytes: 50 })]));
    const underBudgetCleanup = adapter(underBudget);
    await expect(underBudgetCleanup.plan(context(), await underBudgetCleanup.inspect(context()))).resolves.toBeUndefined();

    const noReclaim = new FakePackageCacheOwner(snapshot([cache({ reclaimableBytes: 0 })]));
    const noReclaimCleanup = adapter(noReclaim);
    await expect(noReclaimCleanup.plan(context(), await noReclaimCleanup.inspect(context()))).resolves.toBeUndefined();

    const noAge = context({ maxAgeDays: null });
    const noAgeCleanup = adapter(new FakePackageCacheOwner(snapshot()));
    await expect(noAgeCleanup.plan(noAge, await noAgeCleanup.inspect(noAge))).resolves.toBeUndefined();
  });
});
