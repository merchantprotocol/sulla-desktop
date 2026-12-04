// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Structural copy of the engine's adapter boundary for owner adapters that
 * need to be developed before the engine lands on the epic branch. Keep this
 * exactly compatible with StorageRetentionContracts.ts and replace this file
 * with type-only imports once that contract is part of the branch base.
 */
export type RetentionAdapterCategory = 'docker-images' | 'buildkit-cache' | 'package-cache';
export type RetentionAdapterOperation = 'docker-verified-image-tags' | 'buildkit-builder-cache' | 'package-manager-cache-gc';
export type RetentionAdapterPressureTier = 'normal' | '80' | '90' | '95';
export type RetentionAdapterStatus = 'completed' | 'partial' | 'failed' | 'blocked' | 'expired' | 'cancelled';

export interface RetentionAdapterPolicy {
  automatic: boolean;
  maxAgeDays: number | null;
  maxBytes: number | null;
}

export interface RetentionAdapterDiskSnapshot {
  status: 'measured' | 'unknown';
  totalBytes: number | null;
  freeBytes: number | null;
  usedPercent: number | null;
}

export interface RetentionAdapterUsage {
  status: 'measured' | 'partial' | 'unknown';
  usedBytes: number | null;
  safelyReclaimableBytes: number | null;
  protectedBytes: number | null;
  observedAt: string;
  blockers: string[];
}

export interface RetentionAdapterPlan {
  adapterId: string;
  category: RetentionAdapterCategory;
  operation: RetentionAdapterOperation;
  planId: string;
  createdAt: string;
  expiresAt: string;
  candidateCount: number;
  estimatedReclaimableBytes: number;
}

export interface RetentionAdapterReceipt {
  status: RetentionAdapterStatus;
  completedAt: string;
  removedBytes: number;
  guestFreeSpaceDeltaBytes: number | null;
  skippedCount: number;
  blockerCodes: string[];
}

export interface RetentionAdapterContext {
  policy: RetentionAdapterPolicy;
  pressureTier: RetentionAdapterPressureTier;
  disk: RetentionAdapterDiskSnapshot;
  deadlineAt: number;
  signal: AbortSignal;
  maxCandidates: 1;
}

export interface StorageRetentionAdapterPort {
  readonly category: RetentionAdapterCategory;
  readonly adapterId: string;
  readonly operation: RetentionAdapterOperation;
  inspect(context: RetentionAdapterContext): Promise<RetentionAdapterUsage>;
  plan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): Promise<RetentionAdapterPlan | undefined>;
  execute(plan: RetentionAdapterPlan, context: RetentionAdapterContext): Promise<RetentionAdapterReceipt>;
}

export class RetentionAdapterPolicyGate {
  constructor(private readonly now: () => number = Date.now) {}

  mayPlan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): boolean {
    if (!context.policy.automatic || context.maxCandidates !== 1 || context.signal.aborted
      || !Number.isFinite(context.deadlineAt) || this.now() >= context.deadlineAt) return false;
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
    if (this.now() >= context.deadlineAt) return 'expired';
    return undefined;
  }

  usage(input: Omit<RetentionAdapterUsage, 'observedAt'>, observedAt = new Date(this.now()).toISOString()): RetentionAdapterUsage {
    return { ...input, observedAt, blockers: [...input.blockers] };
  }

  receipt(status: RetentionAdapterStatus, blockerCodes: string[] = [], input: Partial<Pick<RetentionAdapterReceipt, 'removedBytes' | 'guestFreeSpaceDeltaBytes' | 'skippedCount'>> = {}): RetentionAdapterReceipt {
    return {
      status,
      completedAt: new Date(this.now()).toISOString(),
      removedBytes: input.removedBytes ?? 0,
      guestFreeSpaceDeltaBytes: input.guestFreeSpaceDeltaBytes ?? null,
      skippedCount: input.skippedCount ?? 0,
      blockerCodes: [...blockerCodes],
    };
  }
}
