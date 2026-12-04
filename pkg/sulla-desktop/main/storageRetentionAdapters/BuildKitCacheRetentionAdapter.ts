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

/** This is the managed Buildx builder container, not the Docker default builder. */
export const SULLA_MANAGED_BUILDKIT_CONTAINER = 'buildx_buildkit_sulla-images0';

export interface BuildKitCacheRecord {
  id: string;
  lastUsedAt: string;
  /** Exclusive, non-overlapping bytes the owner API can prove are reclaimable. */
  reclaimableBytes: number | null;
  inUse: boolean;
}

export interface BuildKitManagedBuilderSnapshot {
  containerName: string;
  containerId: string;
  driver: 'docker-container' | 'docker' | 'unknown';
  managedBySulla: boolean;
  running: boolean;
  /** Null means the supported owner API could not prove the builder is idle. */
  activeBuildCount: number | null;
  usedBytes: number | null;
  recordsComplete: boolean;
  records: readonly BuildKitCacheRecord[];
}

export interface BuildKitCacheSnapshot {
  complete: boolean;
  observedAt: string;
  builder?: BuildKitManagedBuilderSnapshot;
  blockers?: readonly string[];
}

export interface BuildKitCachePruneRequest {
  containerName: typeof SULLA_MANAGED_BUILDKIT_CONTAINER;
  expectedContainerId: string;
  /** The exact cache record selected in the plan; owners must not widen it. */
  cacheRecordIds: readonly [string];
  unusedBefore: string;
  keepStorageBytes: number;
  /** Owner implementation must recheck this immediately before native prune. */
  requireIdle: true;
  force: false;
}

export interface BuildKitCachePruneResult {
  status: 'completed' | 'partial' | 'blocked';
  removedBytes: number;
  skippedCount: number;
  blockerCode?: string;
}

/**
 * Supported BuildKit owner API. Implementations inspect the actual allowlisted
 * Sulla builder and use its native GC API; they must not read or edit state
 * volumes, start a default builder, or fall back to system prune.
 */
export interface BuildKitCacheRetentionOwnerApi {
  inspectManagedBuilder(): Promise<BuildKitCacheSnapshot>;
  pruneManagedBuilder(request: BuildKitCachePruneRequest): Promise<BuildKitCachePruneResult>;
}

interface BuildKitCacheCandidate {
  containerId: string;
  cacheRecordIds: readonly [string];
  unusedBefore: string;
  keepStorageBytes: number;
  maxAgeDays: number;
  estimatedBytes: number;
}

/** Prunes only old, unused cache on Sulla's known Docker-container BuildKit builder. */
export class BuildKitCacheRetentionAdapter implements StorageRetentionAdapterPort {
  readonly category = 'buildkit-cache' as const;
  readonly adapterId = 'buildkit-cache-retention';
  readonly operation = 'buildkit-builder-cache' as const;

  private readonly planStore: RetentionAdapterPlanStore<BuildKitCacheCandidate>;

  constructor(
    private readonly owner: BuildKitCacheRetentionOwnerApi,
    private readonly policy = new RetentionAdapterPolicyGate(),
    private readonly now: () => number = Date.now,
    newPlanId?: () => string,
  ) {
    this.planStore = new RetentionAdapterPlanStore(this.adapterId, this.category, this.operation, now, newPlanId);
  }

  async inspect(context: RetentionAdapterContext): Promise<RetentionAdapterUsage> {
    const observedAt = new Date(this.now()).toISOString();
    try {
      const snapshot = await this.owner.inspectManagedBuilder();
      const builder = snapshot.builder;
      if (!this.isComplete(snapshot) || !builder) {
        const inventoryObservedAt = Number.isFinite(Date.parse(snapshot.observedAt)) ? snapshot.observedAt : observedAt;
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: snapshot.blockers?.length ? [...snapshot.blockers] : ['buildkit-inventory-incomplete'] }, inventoryObservedAt);
      }
      if (!this.isAllowlisted(builder)) {
        return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['buildkit-builder-not-allowlisted'] }, snapshot.observedAt);
      }

      const blockers = this.builderBlockers(builder);
      const reclaimableBytes = blockers.length ? 0 : this.candidates(builder, context).reduce((sum, candidate) => sum + candidate.estimatedBytes, 0);
      return this.policy.usage({
        status: 'measured',
        usedBytes: builder.usedBytes!,
        safelyReclaimableBytes: Math.min(builder.usedBytes!, reclaimableBytes),
        protectedBytes: Math.max(0, builder.usedBytes! - reclaimableBytes),
        blockers,
      }, snapshot.observedAt);
    } catch {
      return this.policy.usage({ status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: ['buildkit-owner-unavailable'] }, observedAt);
    }
  }

  async plan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): Promise<RetentionAdapterPlan | undefined> {
    if (!this.policy.mayPlan(context, usage) || !this.hasAgeAndSizePolicy(context)) return undefined;
    try {
      const snapshot = await this.owner.inspectManagedBuilder();
      const builder = snapshot.builder;
      if (!this.isComplete(snapshot) || !builder || !this.isAllowlisted(builder) || this.builderBlockers(builder).length) return undefined;
      if (this.policy.executionState(context)) return undefined;
      const candidate = this.candidates(builder, context)[0];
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
    if (!context.policy.automatic || !this.hasAgeAndSizePolicy(context)
      || context.policy.maxAgeDays !== stored.candidate.maxAgeDays
      || context.policy.maxBytes !== stored.candidate.keepStorageBytes) {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('blocked', ['policy-no-longer-allows-buildkit-cache']);
    }

    try {
      const snapshot = await this.owner.inspectManagedBuilder();
      const builder = snapshot.builder;
      if (!this.isComplete(snapshot) || !builder || !this.isAllowlisted(builder)) {
        return this.policy.receipt('blocked', ['buildkit-inventory-incomplete'], { skippedCount: 1 });
      }
      if (this.builderBlockers(builder).length) {
        return this.policy.receipt('blocked', ['buildkit-builder-not-idle'], { skippedCount: 1 });
      }
      const refreshedCandidate = this.candidates(builder, context).find(item => item.containerId === stored.candidate.containerId
        && item.cacheRecordIds[0] === stored.candidate.cacheRecordIds[0]);
      if (builder.containerId !== stored.candidate.containerId || builder.usedBytes! <= stored.candidate.keepStorageBytes
        || !refreshedCandidate) {
        return this.policy.receipt('blocked', ['buildkit-cache-became-ineligible'], { skippedCount: 1 });
      }
      const state = this.policy.executionState(context);
      if (state) return this.policy.receipt(state, [state], { skippedCount: 1 });

      // The owner repeats the idle/identity checks and executes a manager-native
      // prune immediately before acting, closing the check-to-prune race.
      const outcome = await this.owner.pruneManagedBuilder({
        containerName: SULLA_MANAGED_BUILDKIT_CONTAINER,
        expectedContainerId: stored.candidate.containerId,
        cacheRecordIds: stored.candidate.cacheRecordIds,
        unusedBefore: stored.candidate.unusedBefore,
        keepStorageBytes: stored.candidate.keepStorageBytes,
        requireIdle: true,
        force: false,
      });
      this.planStore.delete(plan.planId);
      if (!Number.isSafeInteger(outcome.removedBytes) || outcome.removedBytes < 0) {
        return this.policy.receipt('partial', ['buildkit-reclaimed-size-unknown'], { skippedCount: this.safeCount(outcome.skippedCount) });
      }
      const blockerCodes = outcome.status === 'blocked' ? [outcome.blockerCode ?? 'buildkit-owner-blocked']
        : outcome.status === 'partial' ? ['buildkit-owner-partial'] : [];
      return this.policy.receipt(outcome.status, blockerCodes, {
        removedBytes: outcome.removedBytes,
        skippedCount: this.safeCount(outcome.skippedCount),
      });
    } catch {
      this.planStore.delete(plan.planId);
      return this.policy.receipt('partial', ['buildkit-prune-failed'], { skippedCount: 1 });
    }
  }

  private isComplete(snapshot: BuildKitCacheSnapshot): boolean {
    const builder = snapshot.builder;
    return snapshot.complete && Number.isFinite(Date.parse(snapshot.observedAt)) && !!builder && builder.recordsComplete
      && /^[a-f0-9]{64}$/i.test(builder.containerId)
      && Number.isSafeInteger(builder.usedBytes) && builder.usedBytes! >= 0
      && new Set(builder.records.map(record => record.id)).size === builder.records.length
      && builder.records.every(record => record.id.length > 0 && Number.isFinite(Date.parse(record.lastUsedAt))
        && typeof record.inUse === 'boolean' && (record.reclaimableBytes === null
          || Number.isSafeInteger(record.reclaimableBytes) && record.reclaimableBytes >= 0));
  }

  private isAllowlisted(builder: BuildKitManagedBuilderSnapshot): boolean {
    return builder.containerName === SULLA_MANAGED_BUILDKIT_CONTAINER && builder.managedBySulla && builder.driver === 'docker-container';
  }

  private builderBlockers(builder: BuildKitManagedBuilderSnapshot): string[] {
    if (!builder.running) return ['buildkit-builder-not-running'];
    if (builder.activeBuildCount !== 0) return ['buildkit-builder-not-idle'];
    return [];
  }

  private hasAgeAndSizePolicy(context: RetentionAdapterContext): boolean {
    return context.policy.maxAgeDays !== null && Number.isFinite(context.policy.maxAgeDays) && context.policy.maxAgeDays >= 0
      && context.policy.maxBytes !== null && Number.isSafeInteger(context.policy.maxBytes) && context.policy.maxBytes >= 0;
  }

  private candidates(builder: BuildKitManagedBuilderSnapshot, context: RetentionAdapterContext): BuildKitCacheCandidate[] {
    if (this.builderBlockers(builder).length || !this.hasAgeAndSizePolicy(context)
      || builder.usedBytes! <= context.policy.maxBytes!) return [];
    const cutoff = this.now() - context.policy.maxAgeDays! * 24 * 60 * 60 * 1000;
    const record = builder.records.filter(item => !item.inUse && item.reclaimableBytes !== null && item.reclaimableBytes > 0
      && Date.parse(item.lastUsedAt) <= cutoff)
      .sort((a, b) => Date.parse(a.lastUsedAt) - Date.parse(b.lastUsedAt))[0];
    if (!record || record.reclaimableBytes === null || !Number.isSafeInteger(record.reclaimableBytes)) return [];
    return [{
      containerId: builder.containerId,
      cacheRecordIds: [record.id],
      unusedBefore: new Date(cutoff).toISOString(),
      keepStorageBytes: context.policy.maxBytes!,
      maxAgeDays: context.policy.maxAgeDays!,
      estimatedBytes: record.reclaimableBytes,
    }];
  }

  private safeCount(value: number): number {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }
}
