// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Structural copy of the published engine boundary; its source contract is not in this PR's base yet. */
export type StorageRetentionCategory =
  | 'conversation-runtime'
  | 'conversation-logs'
  | 'application-logs'
  | 'agent-workspaces'
  | 'scratch'
  | 'package-cache'
  | 'provider-cli'
  | 'docker-logs'
  | 'docker-images'
  | 'buildkit-cache'
  | 'postgres';

export type DiagnosticLogRetentionCategory = Extract<StorageRetentionCategory, 'conversation-logs' | 'application-logs'>;
export type StorageRetentionPressureTier = 'normal' | '80' | '90' | '95';
export type StorageRetentionOperation =
  | 'storage-cleanup'
  | 'conversation-runtime-owner-api'
  | 'diagnostic-log-writer'
  | 'docker-verified-image-tags'
  | 'buildkit-builder-cache'
  | 'package-manager-cache-gc'
  | 'provider-cli-version-prune'
  | 'scratch-owner-api';
export type StorageRetentionOperationStatus = 'completed' | 'partial' | 'failed' | 'blocked' | 'expired' | 'cancelled';

export interface StorageRetentionCategoryPolicy {
  automatic: boolean;
  maxAgeDays: number | null;
  maxBytes: number | null;
}

export interface StorageRetentionDiskSnapshot {
  status: 'measured' | 'unknown';
  totalBytes: number | null;
  freeBytes: number | null;
  usedPercent: number | null;
}

export interface StorageRetentionCategoryUsage {
  status: 'measured' | 'partial' | 'unknown';
  usedBytes: number | null;
  safelyReclaimableBytes: number | null;
  protectedBytes: number | null;
  observedAt: string;
  blockers: string[];
}

export interface StorageRetentionOwnerOperationPlan {
  adapterId: string;
  category: StorageRetentionCategory;
  operation: Exclude<StorageRetentionOperation, 'storage-cleanup'>;
  planId: string;
  createdAt: string;
  expiresAt: string;
  candidateCount: number;
  estimatedReclaimableBytes: number;
}

export interface StorageRetentionStorageCleanupPlan {
  adapterId: string;
  category: 'agent-workspaces' | 'conversation-runtime';
  operation: 'storage-cleanup';
  createdAt: string;
  expiresAt: string;
  targetIds: string[];
  estimatedReclaimableBytes: number;
  nextCursor?: string;
}

export type StorageRetentionPlan = StorageRetentionOwnerOperationPlan | StorageRetentionStorageCleanupPlan;

export interface StorageRetentionOperationReceipt {
  status: StorageRetentionOperationStatus;
  completedAt: string;
  removedBytes: number;
  guestFreeSpaceDeltaBytes: number | null;
  skippedCount: number;
  blockerCodes: string[];
  nextCursor?: string;
}

export interface StorageRetentionCleanupAuthority {
  inventory(): Promise<unknown>;
}

export interface StorageRetentionAdapterContext {
  policy: StorageRetentionCategoryPolicy;
  pressureTier: StorageRetentionPressureTier;
  disk: StorageRetentionDiskSnapshot;
  deadlineAt: number;
  signal: AbortSignal;
  maxCandidates: number;
  cursor: string | null;
  cleanup: Pick<StorageRetentionCleanupAuthority, 'inventory'>;
}

export interface StorageRetentionCategoryAdapter {
  readonly category: StorageRetentionCategory;
  readonly adapterId: string;
  readonly operation: StorageRetentionOperation;
  inspect(context: StorageRetentionAdapterContext): Promise<StorageRetentionCategoryUsage>;
  plan(context: StorageRetentionAdapterContext, usage: StorageRetentionCategoryUsage): Promise<StorageRetentionPlan | undefined>;
  execute?(plan: StorageRetentionOwnerOperationPlan, context: StorageRetentionAdapterContext): Promise<StorageRetentionOperationReceipt>;
}

export type RetentionAdapterCategory = StorageRetentionCategory;
export type RetentionAdapterOperation = Exclude<StorageRetentionOperation, 'storage-cleanup'>;
export type RetentionAdapterPressureTier = StorageRetentionPressureTier;
export type RetentionAdapterStatus = StorageRetentionOperationStatus;
export type RetentionAdapterPolicy = StorageRetentionCategoryPolicy;
export type RetentionAdapterDiskSnapshot = StorageRetentionDiskSnapshot;
export type RetentionAdapterUsage = StorageRetentionCategoryUsage;
export type RetentionAdapterPlan = StorageRetentionOwnerOperationPlan;
export type RetentionAdapterReceipt = StorageRetentionOperationReceipt;
export type RetentionAdapterContext = StorageRetentionAdapterContext;

export interface DiagnosticRetentionAdapterPort extends StorageRetentionCategoryAdapter {
  execute(plan: RetentionAdapterPlan, context: RetentionAdapterContext): Promise<RetentionAdapterReceipt>;
}

/** Shared local policy helpers only; engine composition remains owned by the retention story. */
export class RetentionAdapterPolicyGate {
  constructor(private readonly now: () => number = Date.now) {}

  mayPlan(
    context: RetentionAdapterContext,
    usage: RetentionAdapterUsage,
    allowUnconfiguredBounds = false,
    allowAutomaticDisabled = false,
  ): boolean {
    if ((!context.policy.automatic && !allowAutomaticDisabled) || context.signal.aborted || !Number.isFinite(context.deadlineAt) || this.now() >= context.deadlineAt
      || !Number.isSafeInteger(context.maxCandidates) || context.maxCandidates < 1) return false;
    if (usage.status !== 'measured' || usage.usedBytes === null || usage.safelyReclaimableBytes === null) return false;
    const age = context.policy.maxAgeDays;
    const size = context.policy.maxBytes;
    const ageConfigured = age !== null;
    const sizeConfigured = size !== null;
    if (!ageConfigured && !sizeConfigured && !allowUnconfiguredBounds) return false;
    if (ageConfigured && (!Number.isFinite(age) || age! < 0)) return false;
    if (sizeConfigured && (!Number.isSafeInteger(size) || size! < 0)) return false;
    return usage.safelyReclaimableBytes > 0
      && (allowUnconfiguredBounds || ageConfigured || (sizeConfigured && usage.usedBytes > size!));
  }

  executionState(context: RetentionAdapterContext): 'cancelled' | 'expired' | undefined {
    if (context.signal.aborted) return 'cancelled';
    if (!Number.isFinite(context.deadlineAt) || this.now() >= context.deadlineAt) return 'expired';
    return undefined;
  }

  oldEnough(timestampMs: number, maxAgeDays: number | null): boolean {
    return maxAgeDays === null || (Number.isFinite(timestampMs) && Number.isFinite(maxAgeDays)
      && timestampMs <= this.now() - maxAgeDays * 86_400_000);
  }

  usage(input: Omit<RetentionAdapterUsage, 'observedAt'>): RetentionAdapterUsage {
    return { ...input, observedAt: new Date(this.now()).toISOString(), blockers: [...input.blockers] };
  }

  receipt(status: RetentionAdapterStatus, blockerCodes: string[] = [], input: Partial<Pick<RetentionAdapterReceipt, 'removedBytes' | 'skippedCount'>> = {}): RetentionAdapterReceipt {
    return {
      status,
      completedAt: new Date(this.now()).toISOString(),
      removedBytes: input.removedBytes ?? 0,
      guestFreeSpaceDeltaBytes: null,
      skippedCount: input.skippedCount ?? 0,
      blockerCodes: [...blockerCodes],
    };
  }
}
