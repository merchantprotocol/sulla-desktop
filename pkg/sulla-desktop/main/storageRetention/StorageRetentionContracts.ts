// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  StorageCleanupInventory,
  StorageCleanupPlan,
  StorageCleanupReceipt,
} from '@pkg/main/storageCleanup/StorageCleanupService';

export const STORAGE_RETENTION_CATEGORIES = [
  'conversation-runtime',
  'conversation-logs',
  'application-logs',
  'agent-workspaces',
  'scratch',
  'package-cache',
  'provider-cli',
  'docker-logs',
  'docker-images',
  'buildkit-cache',
  'postgres',
] as const;

export type StorageRetentionCategory = typeof STORAGE_RETENTION_CATEGORIES[number];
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
  /** Whether this category may prepare an automatic cleanup plan. Safety checks remain mandatory. */
  automatic: boolean;
  /** Oldest eligible age in days. Null means the category has no age-based expiration. */
  maxAgeDays: number | null;
  /** Soft high-water target in bytes. Null means the category has no size target. */
  maxBytes: number | null;
}

export interface StorageRetentionPolicy {
  version: 1;
  categories: Record<StorageRetentionCategory, StorageRetentionCategoryPolicy>;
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
  /** Stable reason codes only; never place paths, IDs, or log content here. */
  blockers: string[];
}

export interface StorageRetentionCleanupSummary {
  category: StorageRetentionCategory;
  adapterId: string;
  operation: StorageRetentionOperation;
  planId: string;
  status: StorageRetentionOperationStatus;
  targetCount: number;
  estimatedReclaimableBytes: number;
  removedBytes: number;
  guestFreeSpaceDeltaBytes: number | null;
  skippedCount: number;
  blockerCodes: string[];
}

export interface StorageRetentionCategoryRunReceipt {
  status: 'measured' | 'partial' | 'unknown' | 'failed' | 'skipped';
  /** Typed measurement/execution source; omitted only when the category has no registered owner. */
  adapterId?: string;
  operation?: StorageRetentionOperation;
  usage?: StorageRetentionCategoryUsage;
  blockerCode?: string;
  cleanupStatus?: 'not-requested' | 'skipped' | 'completed' | 'partial' | 'failed';
}

export interface StorageRetentionRunReceipt {
  runId: string;
  trigger: StorageRetentionTrigger;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'skipped-overlap';
  pressureTier: StorageRetentionPressureTier;
  disk: StorageRetentionDiskSnapshot;
  categories: Partial<Record<StorageRetentionCategory, StorageRetentionCategoryRunReceipt>>;
  /** Last category reached; the next pass rotates after it to avoid starving lower-priority categories. */
  fairnessCursor: StorageRetentionCategory | null;
  /** Per-adapter pagination cursors, opaque and constrained to safe identifier characters. */
  adapterCursors: Partial<Record<StorageRetentionCategory, string>>;
  cleanupSummary: StorageRetentionCleanupSummary[];
  /** Stable reason code only; never persist an exception message or filesystem path. */
  failureCode?: string;
}

/** Opaque plan for a domain-specific owner API. Detailed candidate state stays in the adapter. */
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

/** Candidate IDs are re-planned by the coordinator through StorageCleanupService before execution. */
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
  /** Stable reason codes only. */
  blockerCodes: string[];
  /** Opaque owner-specific continuation marker; never a path or user-derived content. */
  nextCursor?: string;
}

/** The only deletion path exposed to the worktree adapter. */
export interface StorageRetentionCleanupAuthority {
  inventory(): Promise<StorageCleanupInventory>;
  plan(input: { targetIds: string[] }): Promise<StorageCleanupPlan>;
  execute(planId: string): Promise<StorageCleanupReceipt>;
}

export interface StorageRetentionAdapterContext {
  policy: StorageRetentionCategoryPolicy;
  pressureTier: StorageRetentionPressureTier;
  disk: StorageRetentionDiskSnapshot;
  /** Adapters must stop starting work after this instant and honor the cancellation signal. */
  deadlineAt: number;
  signal: AbortSignal;
  /** Remaining bounded per-pass work cap, including candidates already handled by other adapters. */
  maxCandidates: number;
  /** Last durable cursor for this category, or null on the first pass. */
  cursor: string | null;
  /** Read-only candidates and plan creation; execution is held by the coordinator. */
  cleanup: Pick<StorageRetentionCleanupAuthority, 'inventory'>;
}

/**
 * The coordinator controls when plan/execute run and owns durable receipts. Each adapter must
 * use only its named domain API (StorageCleanupService for `storage-cleanup`; Docker tag APIs for
 * image refs; BuildKit API for cache; writer APIs for logs; package manager GC for package caches).
 * No adapter receives a generic command runner. Plans are opaque and path-free; pressure may
 * reprioritize work but must never relax the policy, ownership checks, or plan preconditions.
 */
export interface StorageRetentionCategoryAdapter {
  readonly category: StorageRetentionCategory;
  readonly adapterId: string;
  readonly operation: StorageRetentionOperation;
  inspect(context: StorageRetentionAdapterContext): Promise<StorageRetentionCategoryUsage>;
  plan(context: StorageRetentionAdapterContext, usage: StorageRetentionCategoryUsage): Promise<StorageRetentionPlan | undefined>;
  /** Required for owner API operations. StorageCleanup plans are executed only by the coordinator. */
  execute?(plan: StorageRetentionOwnerOperationPlan, context: StorageRetentionAdapterContext): Promise<StorageRetentionOperationReceipt>;
}
