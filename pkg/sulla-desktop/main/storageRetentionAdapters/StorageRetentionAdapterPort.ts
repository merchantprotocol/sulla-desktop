// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Structural copy of the adapter boundary in StorageRetentionContracts.ts.
 * The engine is not on this story's base yet; replace these local declarations
 * with type-only imports once the engine contract lands in the epic branch.
 */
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

export type StorageRetentionPressureTier = 'normal' | '80' | '90' | '95';
export type StorageRetentionTrigger = 'startup' | 'hourly' | 'disk-pressure' | 'manual';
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
  category: 'agent-workspaces';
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
  /** The adapters in this story do not call cleanup inventory; this keeps the engine shape compatible. */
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

export interface StorageRetentionAdapterPort extends StorageRetentionCategoryAdapter {
  execute(plan: RetentionAdapterPlan, context: RetentionAdapterContext): Promise<RetentionAdapterReceipt>;
}

export class RetentionAdapterPolicyGate {
  constructor(private readonly now: () => number = Date.now) {}

  mayPlan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): boolean {
    if (!context.policy.automatic || !Number.isSafeInteger(context.maxCandidates) || context.maxCandidates < 1
      || context.signal.aborted || !Number.isFinite(context.deadlineAt) || this.now() >= context.deadlineAt) return false;
    if (usage.status !== 'measured' || usage.usedBytes === null || usage.safelyReclaimableBytes === null) return false;

    const ageConfigured = context.policy.maxAgeDays !== null;
    const sizeConfigured = context.policy.maxBytes !== null;
    if (!ageConfigured && !sizeConfigured) return false;
    if (ageConfigured && (!Number.isFinite(context.policy.maxAgeDays) || context.policy.maxAgeDays! < 0)) return false;
    if (sizeConfigured && (!Number.isSafeInteger(context.policy.maxBytes) || context.policy.maxBytes! < 0)) return false;

    // A configured age is an eligibility ceiling; a configured size is a soft
    // high-water mark. Reclaim only when both configured conditions are met.
    if (sizeConfigured && usage.usedBytes <= context.policy.maxBytes!) return false;
    return ageConfigured || sizeConfigured;
  }

  oldEnough(timestamp: string, maxAgeDays: number | null): boolean {
    if (maxAgeDays === null) return false;
    const value = Date.parse(timestamp);
    return Number.isFinite(value) && value <= this.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  }

  executionState(context: RetentionAdapterContext): 'cancelled' | 'expired' | undefined {
    if (context.signal.aborted) return 'cancelled';
    if (!Number.isFinite(context.deadlineAt) || this.now() >= context.deadlineAt) return 'expired';
    return undefined;
  }

  usage(input: Omit<RetentionAdapterUsage, 'observedAt'>, observedAt = new Date(this.now()).toISOString()): RetentionAdapterUsage {
    return { ...input, observedAt, blockers: [...input.blockers] };
  }

  receipt(status: RetentionAdapterStatus, blockerCodes: string[] = [], input: Partial<Pick<RetentionAdapterReceipt, 'removedBytes' | 'guestFreeSpaceDeltaBytes' | 'skippedCount' | 'nextCursor'>> = {}): RetentionAdapterReceipt {
    return {
      status,
      completedAt: new Date(this.now()).toISOString(),
      removedBytes: input.removedBytes ?? 0,
      guestFreeSpaceDeltaBytes: input.guestFreeSpaceDeltaBytes ?? null,
      skippedCount: input.skippedCount ?? 0,
      blockerCodes: [...blockerCodes],
      ...(input.nextCursor !== undefined ? { nextCursor: input.nextCursor } : {}),
    };
  }
}
