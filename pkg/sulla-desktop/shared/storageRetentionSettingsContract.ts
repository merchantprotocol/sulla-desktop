// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Stable categories exposed by the automatic VM retention settings bridge. */
export const STORAGE_RETENTION_SETTINGS_CATEGORIES = [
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

export type StorageRetentionSettingsCategory = typeof STORAGE_RETENTION_SETTINGS_CATEGORIES[number];
export type StorageRetentionSettingsOperation =
  | 'storage-cleanup'
  | 'diagnostic-log-writer'
  | 'docker-verified-image-tags'
  | 'buildkit-builder-cache'
  | 'package-manager-cache-gc'
  | 'provider-cli-version-prune'
  | 'scratch-owner-api';

/** Renderer-editable limits only. Ownership and the automatic flag stay in the main process. */
export interface StorageRetentionPolicyLimitPatch {
  maxAgeDays?: number;
  maxBytes?: number;
}

export interface StorageRetentionPolicyUpdateInput {
  categories: Partial<Record<StorageRetentionSettingsCategory, StorageRetentionPolicyLimitPatch>>;
}

export interface StorageRetentionCategoryPolicyView {
  maxAgeDays: number | null;
  maxBytes: number | null;
}

export interface StorageRetentionCategoryUsageView {
  status: 'measured' | 'partial' | 'unknown';
  usedBytes: number | null;
  safelyReclaimableBytes: number | null;
  protectedBytes: number | null;
  observedAt: string | null;
  blockers: string[];
}

export interface StorageRetentionCategoryRunView {
  status: 'measured' | 'partial' | 'unknown' | 'failed' | 'skipped';
  operation?: StorageRetentionSettingsOperation;
  cleanupStatus?: 'not-requested' | 'skipped' | 'completed' | 'partial' | 'failed';
  blockerCode?: string;
  usage?: StorageRetentionCategoryUsageView;
}

export interface StorageRetentionCategoryStatusView {
  /** `unavailable` means there is no recent proof of a registered automatic owner. */
  automationStatus: 'enabled' | 'disabled' | 'unavailable';
  /** Null when the retention service has not been composed or its state is unavailable. */
  policy: StorageRetentionCategoryPolicyView | null;
  usage: StorageRetentionCategoryUsageView;
  lastRun: StorageRetentionCategoryRunView | null;
}

export interface StorageRetentionLastReceiptView {
  startedAt: string;
  finishedAt?: string;
  trigger: 'startup' | 'hourly' | 'disk-pressure' | 'manual';
  status: 'running' | 'completed' | 'partial' | 'failed' | 'skipped-overlap';
  pressureTier: 'normal' | '80' | '90' | '95';
  disk: {
    status: 'measured' | 'unknown';
    totalBytes: number | null;
    freeBytes: number | null;
    usedPercent: number | null;
  };
  categories: Partial<Record<StorageRetentionSettingsCategory, StorageRetentionCategoryRunView>>;
  cleanupSummary: Array<{
    category: StorageRetentionSettingsCategory;
    operation: StorageRetentionSettingsOperation;
    status: 'completed' | 'partial' | 'failed' | 'blocked' | 'expired' | 'cancelled';
    targetCount: number;
    estimatedReclaimableBytes: number;
    removedBytes: number;
    guestFreeSpaceDeltaBytes: number | null;
    skippedCount: number;
    blockerCodes: string[];
  }>;
  failureCode?: string;
}

export interface StorageRetentionStatusView {
  available: boolean;
  categories: Record<StorageRetentionSettingsCategory, StorageRetentionCategoryStatusView>;
  lastReceipt: StorageRetentionLastReceiptView | null;
}

export type StorageRetentionPolicyUpdateResult =
  | { ok: true; status: StorageRetentionStatusView }
  | { ok: false; error: 'invalid-policy' | 'unavailable' | 'update-failed'; status: StorageRetentionStatusView };
