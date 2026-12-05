// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RetentionAdapterPlanStore } from './RetentionAdapterPlanStore';
import {
  RetentionAdapterPolicyGate,
  type RetentionAdapterContext,
  type RetentionAdapterPlan,
  type RetentionAdapterReceipt,
  type RetentionAdapterUsage,
  type StorageRetentionAdapterPort,
} from './StorageRetentionAdapterPort';

export type SharedPackageCacheKey = 'shared-yarn' | 'shared-npm' | 'shared-pnpm';
export type PackageCacheManager = 'yarn' | 'npm' | 'pnpm';

export interface SharedPackageCacheSnapshot {
  cacheKey: SharedPackageCacheKey;
  manager: PackageCacheManager;
  /** Owner API has proven this is Sulla's known shared package cache. */
  managedBySulla: boolean;
  nativeGcAvailable: boolean;
  generation: string;
  usedBytes: number | null;
  /** Exclusive, manager-reported bytes eligible for native GC at this snapshot. */
  reclaimableBytes: number | null;
  lastUsedAt: string;
  jobInventoryComplete: boolean;
  /** Active, queued, parked, paused, retryable or recovery jobs referencing this cache. */
  protectedJobCount: number | null;
  installerInventoryComplete: boolean;
  activeInstallerCount: number | null;
}

export interface PackageManagerCacheSnapshot {
  complete: boolean;
  observedAt: string;
  caches: readonly SharedPackageCacheSnapshot[];
  blockers?: readonly string[];
}

export interface PackageManagerCacheGcRequest {
  cacheKey: SharedPackageCacheKey;
  expectedGeneration: string;
  unusedBefore: string;
  targetBytes: number;
  /** Owner implementation must recheck jobs and installers, then use the manager's native GC. */
  requireNoProtectedOwners: true;
  requireNoActiveInstallers: true;
  managerNativeGc: true;
  force: false;
}

export interface PackageManagerCacheGcResult {
  status: 'completed' | 'partial' | 'blocked';
  removedBytes: number;
  skippedCount: number;
  blockerCode?: string;
}

/**
 * Supported Sulla owner API for only the shared npm/Yarn/pnpm stores. It must
 * map these opaque cache keys to fixed manager-owned targets and never accept
 * arbitrary paths or fall back to generic filesystem deletion.
 */
export interface PackageManagerCacheRetentionOwnerApi {
  inspectSharedCaches(): Promise<PackageManagerCacheSnapshot>;
  collectSharedCache(request: PackageManagerCacheGcRequest): Promise<PackageManagerCacheGcResult>;
}

interface PackageCacheCandidate {
  cacheKey: SharedPackageCacheKey;
  manager: PackageCacheManager;
  generation: string;
  lastUsedAt: string;
  unusedBefore: string;
  targetBytes: number;
  maxAgeDays: number;
  estimatedBytes: number;
}

/** Applies manager-native GC only to proven shared stores with no live owners. */
export class PackageManagerCacheRetentionAdapter implements StorageRetentionAdapterPort {
  readonly category = 'package-cache' as const;
  readonly adapterId = 'package-manager-cache-retention';
  readonly operation = 'package-manager-cache-gc' as const;

  private readonly planStore: RetentionAdapterPlanStore<PackageCacheCandidate>;

  constructor(
    private readonly owner: PackageManagerCacheRetentionOwnerApi,
    private readonly policy = new RetentionAdapterPolicyGate(),
    private readonly now: () => number = Date.now,
    newPlanId?: () => string,
  ) {
    this.planStore = new RetentionAdapterPlanStore(this.adapterId, this.category, this.operation, now, newPlanId);
  }

  async inspect(context: RetentionAdapterContext): Promise<RetentionAdapterUsage> {
    const observedAt = new Date(this.now()).toISOString();
    try {
      const snapshot = await this.owner.inspectSharedCaches();
      if (!snapshot.complete || !Number.isFinite(Date.parse(snapshot.observedAt))) {
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: snapshot.blockers?.length ? [...snapshot.blockers] : ['package-cache-inventory-incomplete'] }, observedAt);
      }

      const caches = [...snapshot.caches];
      if (caches.some(cache => !this.isComplete(cache))) {
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['package-cache-owner-state-unknown'] }, snapshot.observedAt);
      }

      const usedBytes = caches.reduce((sum, cache) => sum + cache.usedBytes!, 0);
      if (!Number.isSafeInteger(usedBytes)) {
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['package-cache-size-unknown'] }, snapshot.observedAt);
      }
      const reclaimableBytes = this.candidates(this.managedCaches(caches), context).reduce((sum, candidate) => sum + candidate.estimatedBytes, 0);
      const blockers = new Set<string>();
      if (caches.some(cache => !cache.managedBySulla)) blockers.add('package-cache-unmanaged');
      if (caches.some(cache => !cache.nativeGcAvailable)) blockers.add('package-cache-native-gc-unavailable');
      if (caches.some(cache => this.ownerBlockers(cache).length > 0)) blockers.add('package-cache-in-use');
      return this.policy.usage({
        status: 'measured',
        usedBytes,
        safelyReclaimableBytes: Math.min(usedBytes, reclaimableBytes),
        protectedBytes: Math.max(0, usedBytes - reclaimableBytes),
        blockers: [...blockers],
      }, snapshot.observedAt);
    } catch {
      return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['package-cache-owner-unavailable'] }, observedAt);
    }
  }

  async plan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): Promise<RetentionAdapterPlan | undefined> {
    if (!this.policy.mayPlan(context, usage) || !this.hasAgeAndSizePolicy(context)) return undefined;
    try {
      const snapshot = await this.owner.inspectSharedCaches();
      if (!snapshot.complete || !Number.isFinite(Date.parse(snapshot.observedAt))) return undefined;
      const caches = this.managedCaches(snapshot.caches);
      if (caches.some(cache => !this.isComplete(cache))) return undefined;
      if (this.policy.executionState(context)) return undefined;
      const candidate = this.candidates(caches, context)[0];
      return candidate ? this.planStore.create(candidate, candidate.estimatedBytes) : undefined;
    } catch {
      return undefined;
    }
  }

  async execute(plan: RetentionAdapterPlan, context: RetentionAdapterContext): Promise<RetentionAdapterReceipt> {
    const stop = this.policy.executionState(context);
    if (stop) return this.policy.receipt(stop, [stop]);
    const stored = this.planStore.resolve(plan);
    if (!stored) return this.policy.receipt('blocked', ['plan-not-owned']);
    if (stored.expired) {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('expired', ['plan-expired']);
    }
    const candidate = stored.candidate;
    if (!context.policy.automatic || !this.hasAgeAndSizePolicy(context)
      || context.policy.maxAgeDays !== candidate.maxAgeDays || context.policy.maxBytes !== candidate.targetBytes) {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('blocked', ['policy-no-longer-allows-package-cache']);
    }

    try {
      const snapshot = await this.owner.inspectSharedCaches();
      if (!snapshot.complete || !Number.isFinite(Date.parse(snapshot.observedAt))) {
        return this.policy.receipt('blocked', ['package-cache-inventory-incomplete'], { skippedCount: 1 });
      }
      const current = this.managedCaches(snapshot.caches).find(cache => cache.cacheKey === candidate.cacheKey);
      if (!current || !this.isComplete(current)) {
        return this.policy.receipt('blocked', ['package-cache-owner-state-unknown'], { skippedCount: 1 });
      }
      if (this.ownerBlockers(current).length) {
        return this.policy.receipt('blocked', ['package-cache-in-use'], { skippedCount: 1 });
      }
      const stillEligible = this.candidates([current], context).find(item => item.generation === candidate.generation
        && item.lastUsedAt === candidate.lastUsedAt && item.targetBytes === candidate.targetBytes);
      if (!stillEligible) return this.policy.receipt('blocked', ['package-cache-became-ineligible'], { skippedCount: 1 });
      const state = this.policy.executionState(context);
      if (state) return this.policy.receipt(state, [state], { skippedCount: 1 });

      // Owner repeats its protected-job/installer checks immediately before
      // manager-native GC, so a queued or parked job racing the plan is kept.
      const outcome = await this.owner.collectSharedCache({
        cacheKey: candidate.cacheKey,
        expectedGeneration: candidate.generation,
        unusedBefore: candidate.unusedBefore,
        targetBytes: candidate.targetBytes,
        requireNoProtectedOwners: true,
        requireNoActiveInstallers: true,
        managerNativeGc: true,
        force: false,
      });
      this.planStore.delete(plan.planId);
      if (!Number.isSafeInteger(outcome.removedBytes) || outcome.removedBytes < 0) {
        return this.policy.receipt('partial', ['package-cache-reclaimed-size-unknown'], { skippedCount: this.safeCount(outcome.skippedCount) });
      }
      const blockerCodes = outcome.status === 'blocked' ? [outcome.blockerCode ?? 'package-cache-owner-blocked']
        : outcome.status === 'partial' ? ['package-cache-owner-partial'] : [];
      return this.policy.receipt(outcome.status, blockerCodes, {
        removedBytes: outcome.removedBytes,
        skippedCount: this.safeCount(outcome.skippedCount),
      });
    } catch {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('partial', ['package-cache-gc-failed'], { skippedCount: 1 });
    }
  }

  private managedCaches(caches: readonly SharedPackageCacheSnapshot[]): SharedPackageCacheSnapshot[] {
    return caches.filter(cache => this.managerFor(cache.cacheKey) === cache.manager && cache.managedBySulla && cache.nativeGcAvailable);
  }

  private isComplete(cache: SharedPackageCacheSnapshot): boolean {
    return cache.generation.length > 0 && Number.isSafeInteger(cache.usedBytes) && cache.usedBytes! >= 0
      && Number.isSafeInteger(cache.reclaimableBytes) && cache.reclaimableBytes! >= 0
      && Number.isFinite(Date.parse(cache.lastUsedAt)) && cache.jobInventoryComplete
      && cache.protectedJobCount !== null && Number.isSafeInteger(cache.protectedJobCount) && cache.protectedJobCount >= 0
      && cache.installerInventoryComplete && cache.activeInstallerCount !== null
      && Number.isSafeInteger(cache.activeInstallerCount) && cache.activeInstallerCount >= 0;
  }

  private ownerBlockers(cache: SharedPackageCacheSnapshot): string[] {
    const blockers: string[] = [];
    if (cache.protectedJobCount !== 0) blockers.push('package-cache-protected-job');
    if (cache.activeInstallerCount !== 0) blockers.push('package-cache-active-installer');
    return blockers;
  }

  private managerFor(cacheKey: SharedPackageCacheKey): PackageCacheManager {
    if (cacheKey === 'shared-yarn') return 'yarn';
    if (cacheKey === 'shared-npm') return 'npm';
    return 'pnpm';
  }

  private hasAgeAndSizePolicy(context: RetentionAdapterContext): boolean {
    return context.policy.maxAgeDays !== null && Number.isFinite(context.policy.maxAgeDays) && context.policy.maxAgeDays >= 0
      && context.policy.maxBytes !== null && Number.isSafeInteger(context.policy.maxBytes) && context.policy.maxBytes >= 0;
  }

  private candidates(caches: readonly SharedPackageCacheSnapshot[], context: RetentionAdapterContext): PackageCacheCandidate[] {
    if (!context.policy.automatic || !this.hasAgeAndSizePolicy(context)) return [];
    const cutoff = this.now() - context.policy.maxAgeDays! * 24 * 60 * 60 * 1000;
    return caches.filter(cache => this.isComplete(cache) && this.ownerBlockers(cache).length === 0
      && cache.usedBytes! > context.policy.maxBytes! && cache.reclaimableBytes! > 0
      && Date.parse(cache.lastUsedAt) <= cutoff)
      .map(cache => ({
        cacheKey: cache.cacheKey,
        manager: cache.manager,
        generation: cache.generation,
        lastUsedAt: cache.lastUsedAt,
        unusedBefore: new Date(cutoff).toISOString(),
        targetBytes: context.policy.maxBytes!,
        maxAgeDays: context.policy.maxAgeDays!,
        estimatedBytes: Math.min(cache.usedBytes!, cache.reclaimableBytes!),
      }))
      .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt));
  }

  private safeCount(value: number): number {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
}
