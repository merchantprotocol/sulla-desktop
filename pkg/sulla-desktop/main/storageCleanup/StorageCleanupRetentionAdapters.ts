// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  StorageRetentionAdapterContext,
  StorageRetentionCategory,
  StorageRetentionCategoryAdapter,
  StorageRetentionCategoryUsage,
  StorageRetentionOperation,
  StorageRetentionOperationReceipt,
  StorageRetentionOwnerOperationPlan,
  StorageRetentionPlan,
  StorageRetentionStorageCleanupPlan,
} from '../storageRetention/StorageRetentionContracts';
import type { StorageCleanupInventory, StorageCleanupService, StorageCleanupTarget } from './StorageCleanupService';

interface RetentionCandidateSet {
  inventory: StorageCleanupInventory;
  targets:   StorageCleanupTarget[];
  aged:      StorageCleanupTarget[];
  usage:     StorageRetentionCategoryUsage;
}

/** Shared age/budget projection; every returned ID still passes StorageCleanupService at plan and execution. */
abstract class StorageCleanupRetentionAdapter implements StorageRetentionCategoryAdapter {
  abstract readonly category: StorageRetentionCategory;
  abstract readonly adapterId: string;
  abstract readonly operation: StorageRetentionOperation;
  protected abstract readonly sources: readonly StorageCleanupTarget['source'][];

  constructor(protected readonly now:() => Date = () => new Date()) {}

  async inspect(context:StorageRetentionAdapterContext):Promise<StorageRetentionCategoryUsage> {
    const inventory = await context.cleanup.inventory();
    return this.project(inventory, context).usage;
  }

  protected async candidates(context:StorageRetentionAdapterContext):Promise<RetentionCandidateSet> {
    const inventory = await context.cleanup.inventory();
    return this.project(inventory, context);
  }

  protected isWithinAge(target:Pick<StorageCleanupTarget, 'lastActivityAt'>, context:StorageRetentionAdapterContext):boolean {
    const days = context.policy.maxAgeDays;
    if (days === null || !Number.isFinite(days) || days < 0 || !target.lastActivityAt) return false;
    const activity = Date.parse(target.lastActivityAt);
    return Number.isFinite(activity) && activity <= this.now().getTime() - days * 24 * 60 * 60_000;
  }

  protected hasTime(context:StorageRetentionAdapterContext):boolean {
    return !context.signal.aborted && this.now().getTime() < context.deadlineAt;
  }

  protected project(inventory:StorageCleanupInventory, context:StorageRetentionAdapterContext):RetentionCandidateSet {
    const targets = inventory.targets.filter(target => this.sources.includes(target.source));
    const aged = targets.filter(target => target.selectable && this.isWithinAge(target, context));
    const usedBytes = targets.every(target => target.allocatedBytes !== null)
      ? targets.reduce((sum, target) => sum + (target.allocatedBytes ?? 0), 0)
      : null;
    const complete = inventory.status === 'ready' && inventory.authorityAvailable && inventory.runtimeAvailable && usedBytes !== null;
    const safelyReclaimableBytes = complete
      ? aged.reduce((sum, target) => sum + (target.recoverableBytes ?? 0), 0)
      : null;
    const protectedBytes = usedBytes === null || safelyReclaimableBytes === null
      ? null
      : Math.max(0, usedBytes - safelyReclaimableBytes);
    const blockers = Array.from(new Set([
      ...targets.filter(target => !target.selectable).map(target => target.reasonCode),
      ...(complete ? [] : ['storage-inventory-incomplete']),
    ])).filter(value => /^[a-z][a-z0-9-]{0,63}$/.test(value));
    return {
      inventory,
      targets,
      aged: complete ? aged : [],
      usage: {
        status: complete ? 'measured' : targets.length === 0 && inventory.status === 'ready' ? 'measured' : 'partial',
        usedBytes,
        safelyReclaimableBytes: complete ? safelyReclaimableBytes : targets.length === 0 && inventory.status === 'ready' ? 0 : null,
        protectedBytes: complete ? protectedBytes : null,
        observedAt: this.now().toISOString(),
        blockers,
      },
    };
  }

  protected orderedAged(targets:StorageCleanupTarget[], cursor:string | null):StorageCleanupTarget[] {
    const ordered = [...targets].sort((left, right) => left.id.localeCompare(right.id));
    if (!cursor) return ordered;
    const index = ordered.findIndex(target => target.id === cursor);
    return index < 0 ? ordered : [...ordered.slice(index + 1), ...ordered.slice(0, index + 1)];
  }
}

abstract class StorageCleanupPlanAdapter extends StorageCleanupRetentionAdapter {
  readonly operation = 'storage-cleanup' as const;

  async plan(context:StorageRetentionAdapterContext, usage:StorageRetentionCategoryUsage):Promise<StorageRetentionPlan | undefined> {
    if (!context.policy.automatic || usage.status !== 'measured' || !this.hasTime(context)) return undefined;
    const selection = await this.candidates(context);
    if (!this.hasTime(context)) return undefined;
    const limit = Math.max(0, Math.min(context.maxCandidates, selection.aged.length));
    if (limit === 0) return undefined;
    const ordered = this.orderedAged(selection.aged, context.cursor);
    const targets = ordered.slice(0, limit);
    const more = ordered.length > targets.length;
    const estimatedReclaimableBytes = targets.reduce((sum, target) => sum + (target.recoverableBytes ?? 0), 0);
    const createdAt = this.now();
    const plan:StorageRetentionStorageCleanupPlan = {
      adapterId: this.adapterId,
      category: this.category as StorageRetentionStorageCleanupPlan['category'],
      operation: 'storage-cleanup',
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(Math.min(context.deadlineAt, createdAt.getTime() + 5 * 60_000)).toISOString(),
      targetIds: targets.map(target => target.id),
      estimatedReclaimableBytes,
      ...(more ? { nextCursor: targets.at(-1)!.id } : {}),
    };
    return plan;
  }
}

/** Expires old, inactive conversation runtime roots only after the shared owner/Git/mount checks pass. */
export class ConversationRuntimeRetentionAdapter extends StorageCleanupPlanAdapter {
  readonly category = 'conversation-runtime' as const;
  readonly adapterId = 'conversation-runtime';
  protected readonly sources = ['conversation-runtime'] as const;
}

/** Handles finished agent workspaces and checkouts; explicit owner release and remote custody are mandatory. */
export class FinishedWorkspaceRetentionAdapter extends StorageCleanupPlanAdapter {
  readonly category = 'agent-workspaces' as const;
  readonly adapterId = 'finished-workspaces';
  protected readonly sources = ['agent', 'worktree'] as const;
}

/** Managed scratch is owned by an exact durable job id and still deletes only via StorageCleanupService. */
export class ManagedScratchRetentionAdapter extends StorageCleanupRetentionAdapter {
  readonly category = 'scratch' as const;
  readonly adapterId = 'managed-scratch';
  readonly operation = 'scratch-owner-api' as const;
  protected readonly sources = ['scratch'] as const;

  constructor(
    private readonly cleanup:Pick<StorageCleanupService, 'plan' | 'execute'>,
    now:() => Date = () => new Date(),
  ) {
    super(now);
  }

  async plan(context:StorageRetentionAdapterContext, usage:StorageRetentionCategoryUsage):Promise<StorageRetentionPlan | undefined> {
    if (!context.policy.automatic || usage.status !== 'measured' || !this.hasTime(context)) return undefined;
    const selection = await this.candidates(context);
    if (!this.hasTime(context)) return undefined;
    const ordered = this.orderedAged(selection.aged, context.cursor);
    const targetIds = ordered.slice(0, Math.max(0, Math.min(context.maxCandidates, ordered.length))).map(target => target.id);
    if (targetIds.length === 0) return undefined;
    let cleanupPlan;
    try {
      cleanupPlan = await this.cleanup.plan({ targetIds });
    } catch {
      return undefined;
    }
    if (!this.hasTime(context) || cleanupPlan.blocked.length > 0 || cleanupPlan.targets.length !== targetIds.length
      || cleanupPlan.targets.some(target => !this.isWithinAge(target, context))) return undefined;
    return {
      adapterId: this.adapterId,
      category: this.category,
      operation: this.operation,
      planId: cleanupPlan.id,
      createdAt: cleanupPlan.createdAt,
      expiresAt: cleanupPlan.expiresAt,
      candidateCount: cleanupPlan.targets.length,
      estimatedReclaimableBytes: cleanupPlan.estimatedRecoverableBytes,
    };
  }

  async execute(plan:StorageRetentionOwnerOperationPlan, context:StorageRetentionAdapterContext):Promise<StorageRetentionOperationReceipt> {
    const completedAt = this.now().toISOString();
    if (plan.adapterId !== this.adapterId || plan.category !== this.category || plan.operation !== this.operation
      || Date.parse(plan.expiresAt) <= this.now().getTime() || !this.hasTime(context)) {
      return { status: 'expired', completedAt, removedBytes: 0, guestFreeSpaceDeltaBytes: null, skippedCount: plan.candidateCount,
        blockerCodes: ['scratch-plan-expired'] };
    }
    try {
      const receipt = await this.cleanup.execute(plan.planId);
      const status:StorageRetentionOperationReceipt['status'] = receipt.status === 'completed' ? 'completed'
        : receipt.status === 'partial' ? 'partial'
          : receipt.status === 'expired' ? 'expired'
            : receipt.status === 'cancelled' ? 'cancelled'
              : receipt.status === 'failed' || receipt.status === 'interrupted' ? 'failed' : 'blocked';
      const blockerCodes = Array.from(new Set(receipt.targets.flatMap(target => target.status === 'removed' ? []
        : [target.status === 'partial' ? 'scratch-removal-partial' : target.status === 'failed' ? 'scratch-removal-failed' : 'scratch-owner-revalidated'])));
      return {
        status,
        completedAt: receipt.finishedAt ?? completedAt,
        removedBytes: receipt.removedBytes,
        guestFreeSpaceDeltaBytes: receipt.guestFreeSpaceDeltaBytes,
        skippedCount: receipt.targets.filter(target => target.status !== 'removed').length,
        blockerCodes,
      };
    } catch {
      return { status: 'failed', completedAt, removedBytes: 0, guestFreeSpaceDeltaBytes: null,
        skippedCount: plan.candidateCount, blockerCodes: ['scratch-cleanup-failed'] };
    }
  }
}

