// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  StorageCleanupReceipt,
} from '@pkg/main/storageCleanup/StorageCleanupService';
import type {
  StorageRetentionAdapterContext,
  StorageRetentionCategoryAdapter,
  StorageRetentionCategoryUsage,
  StorageRetentionCleanupAuthority,
  StorageRetentionCleanupSummary,
  StorageRetentionOperationReceipt,
  StorageRetentionOperationStatus,
  StorageRetentionOwnerOperationPlan,
  StorageRetentionPlan,
  StorageRetentionStorageCleanupPlan,
} from './StorageRetentionContracts';

const MAX_CANDIDATES_PER_PASS = 30;
const MAX_PLAN_TTL_MS = 5 * 60 * 1000;

/** Validates opaque plans and is the coordinator's sole StorageCleanupService execution path. */
export class StorageRetentionPlanExecutor {
  constructor(
    private readonly cleanup: StorageRetentionCleanupAuthority,
    private readonly now: () => Date,
  ) {}

  validateUsage(usage: StorageRetentionCategoryUsage): StorageRetentionCategoryUsage {
    if (!usage || !['measured', 'partial', 'unknown'].includes(usage.status)
      || !(usage.usedBytes === null || this.nonNegativeSafeInteger(usage.usedBytes))
      || !(usage.safelyReclaimableBytes === null || this.nonNegativeSafeInteger(usage.safelyReclaimableBytes))
      || !(usage.protectedBytes === null || this.nonNegativeSafeInteger(usage.protectedBytes))
      || !Number.isFinite(Date.parse(usage.observedAt)) || new Date(usage.observedAt).toISOString() !== usage.observedAt
      || !Array.isArray(usage.blockers) || !usage.blockers.every(code => this.isReasonCode(code))) {
      throw new Error('Invalid category usage');
    }
    if (usage.usedBytes !== null
      && ((usage.safelyReclaimableBytes !== null && usage.safelyReclaimableBytes > usage.usedBytes)
        || (usage.protectedBytes !== null && usage.protectedBytes > usage.usedBytes))) {
      throw new Error('Category usage exceeds measured bytes');
    }
    return structuredClone(usage);
  }

  isValidPlan(
    plan: StorageRetentionPlan,
    adapter: StorageRetentionCategoryAdapter,
    startedAt: number,
    deadlineAt: number,
    remainingCandidates: number,
  ): boolean {
    const createdAt = Date.parse(plan?.createdAt ?? '');
    const expiresAt = Date.parse(plan?.expiresAt ?? '');
    const common = Boolean(plan)
      && plan.adapterId === adapter.adapterId
      && plan.category === adapter.category
      && plan.operation === adapter.operation
      && Number.isFinite(createdAt) && createdAt >= startedAt && createdAt <= deadlineAt
      && Number.isFinite(expiresAt) && expiresAt > this.now().getTime() && expiresAt > createdAt && expiresAt - createdAt <= MAX_PLAN_TTL_MS
      && this.nonNegativeSafeInteger(plan.estimatedReclaimableBytes);
    if (!common) return false;
    if (plan.operation === 'storage-cleanup') {
      return (plan.category === 'agent-workspaces' || plan.category === 'conversation-runtime')
        && Array.isArray(plan.targetIds)
        && plan.targetIds.length > 0 && plan.targetIds.length <= Math.min(remainingCandidates, MAX_CANDIDATES_PER_PASS)
        && new Set(plan.targetIds).size === plan.targetIds.length
        && plan.targetIds.every(targetId => this.isSafeIdentifier(targetId))
        && (plan.nextCursor === undefined || this.isCursor(plan.nextCursor));
    }
    return typeof plan.planId === 'string' && this.isSafeIdentifier(plan.planId)
      && Number.isSafeInteger(plan.candidateCount) && plan.candidateCount > 0 && plan.candidateCount <= remainingCandidates;
  }

  validateExecutionReceipt(
    plan: StorageRetentionOwnerOperationPlan,
    result: StorageRetentionOperationReceipt,
  ): StorageRetentionCleanupSummary {
    if (!result || !['completed', 'partial', 'failed', 'blocked', 'expired', 'cancelled'].includes(result.status)
      || !Number.isFinite(Date.parse(result.completedAt))
      || !this.nonNegativeSafeInteger(result.removedBytes)
      || !(result.guestFreeSpaceDeltaBytes === null || Number.isSafeInteger(result.guestFreeSpaceDeltaBytes))
      || !Number.isSafeInteger(result.skippedCount) || result.skippedCount < 0
      || !Array.isArray(result.blockerCodes) || !result.blockerCodes.every(code => this.isReasonCode(code))
      || (result.nextCursor !== undefined && !this.isCursor(result.nextCursor))) {
      throw new Error('Invalid category execution receipt');
    }
    return {
      category: plan.category,
      adapterId: plan.adapterId,
      operation: plan.operation,
      planId: plan.planId,
      status: result.status as StorageRetentionOperationStatus,
      targetCount: plan.candidateCount,
      estimatedReclaimableBytes: plan.estimatedReclaimableBytes,
      removedBytes: result.removedBytes,
      guestFreeSpaceDeltaBytes: result.guestFreeSpaceDeltaBytes,
      skippedCount: result.skippedCount,
      blockerCodes: [...new Set(result.blockerCodes)],
    };
  }

  async executeStorageCleanupPlan(
    plan: StorageRetentionStorageCleanupPlan,
    context: Pick<StorageRetentionAdapterContext, 'signal' | 'deadlineAt'>,
  ): Promise<StorageRetentionCleanupSummary | undefined> {
    if (this.passExpired(context.signal, context.deadlineAt)) return undefined;
    const safePlan = await this.cleanup.plan({ targetIds: [...plan.targetIds] });
    // StorageCleanup planning does I/O too; an over-budget revalidation must never reach delete.
    if (this.passExpired(context.signal, context.deadlineAt)) return undefined;
    if (safePlan.targets.length !== plan.targetIds.length || safePlan.blocked.length > 0
      || safePlan.targets.some(target => !this.matchesStorageCleanupCategory(target.source, plan.category))) {
      throw new Error('StorageCleanup no longer validates every requested target');
    }
    const receipt = await this.cleanup.execute(safePlan.id);
    if (receipt.planId !== safePlan.id) throw new Error('StorageCleanup returned a mismatched receipt');
    const status = this.storageCleanupStatus(receipt.status);
    const blockerCodes = Array.from(new Set(receipt.targets.flatMap(target => {
      if (target.status === 'removed') return [];
      if (target.status === 'blocked') return ['target-revalidated-as-blocked'];
      if (target.status === 'failed') return ['target-operation-failed'];
      if (target.status === 'partial') return ['target-operation-partial'];
      return ['target-operation-incomplete'];
    })));
    return {
      category: plan.category,
      adapterId: plan.adapterId,
      operation: plan.operation,
      planId: safePlan.id,
      status,
      targetCount: safePlan.targets.length,
      estimatedReclaimableBytes: safePlan.estimatedRecoverableBytes,
      removedBytes: this.nonNegativeSafeInteger(receipt.removedBytes) ? receipt.removedBytes : 0,
      guestFreeSpaceDeltaBytes: Number.isSafeInteger(receipt.guestFreeSpaceDeltaBytes) ? receipt.guestFreeSpaceDeltaBytes : null,
      skippedCount: receipt.targets.filter(target => target.status !== 'removed').length,
      blockerCodes,
    };
  }

  private storageCleanupStatus(status: StorageCleanupReceipt['status']): StorageRetentionOperationStatus {
    if (status === 'completed') return 'completed';
    if (status === 'partial') return 'partial';
    if (status === 'expired') return 'expired';
    if (status === 'cancelled') return 'cancelled';
    if (status === 'failed') return 'failed';
    return 'partial';
  }

  private matchesStorageCleanupCategory(source: string, category: StorageRetentionStorageCleanupPlan['category']): boolean {
    return category === 'agent-workspaces'
      ? source === 'agent' || source === 'worktree'
      : source === 'conversation-runtime' || source === 'conversation-child';
  }

  private passExpired(signal: AbortSignal, deadlineAt: number): boolean {
    return signal.aborted || this.now().getTime() >= deadlineAt;
  }

  private nonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  private isReasonCode(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value);
  }

  private isSafeIdentifier(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(value);
  }

  private isCursor(value: unknown): value is string {
    return this.isSafeIdentifier(value);
  }
}
