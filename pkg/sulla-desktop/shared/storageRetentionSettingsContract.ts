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

/** Settings keys (SullaSettingsModel, the one Redis-backed store) for agent transcript storage. */
export const AGENT_TRANSCRIPT_CAP_GB_SETTING = 'agentTranscriptCapGb';
export const AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING = 'agentTranscriptMaxAgeDays';

/** Agent transcript storage limits (Settings > Storage). */
export interface AgentTranscriptStorageSettings {
  /** Total transcript storage cap in GB; null means no cap. */
  agentTranscriptCapGb: number | null;
  /** Age horizon in days; rows older than this are removed. */
  agentTranscriptMaxAgeDays: number;
}

export type AgentTranscriptStorageSettingsPatch = Partial<AgentTranscriptStorageSettings>;

/** Read-only usage readout returned by getAgentTranscriptStorageUsage. */
export interface AgentTranscriptStorageUsage {
  /** pg_total_relation_size of agent_transcript_messages, every partition incl. indexes and TOAST. */
  totalBytes: number;
  rowCount: number;
  /** The effective cap in bytes; null when no cap is set. */
  capBytes: number | null;
  lastPruneAt: string | null;
  /** Bytes the last prune handed back to the VM disk (dropped/truncated partition files). */
  lastReturnedBytes: number;
}

export type AgentTranscriptStorageSettingsUpdateResult =
  | { ok: true; settings: AgentTranscriptStorageSettings }
  | { ok: false; error: 'unavailable' | 'update-failed'; settings: AgentTranscriptStorageSettings };

/**
 * The single normalizer for transcript storage settings, used by every reader
 * and writer. Text, NaN, zero and negative values fall back to the default;
 * values outside the range are clamped. "No cap" is null (or 'none'/'no-cap').
 */
export class AgentTranscriptStorageSettingsNormalizer {
  static readonly DEFAULT_CAP_GB = 2;
  static readonly MIN_CAP_GB = 0.5;
  static readonly MAX_CAP_GB = 1024;
  static readonly DEFAULT_MAX_AGE_DAYS = 7;
  static readonly MIN_MAX_AGE_DAYS = 1;
  static readonly MAX_MAX_AGE_DAYS = 365;
  static readonly BYTES_PER_GB = 1024 * 1024 * 1024;

  defaults(): AgentTranscriptStorageSettings {
    return {
      agentTranscriptCapGb:      AgentTranscriptStorageSettingsNormalizer.DEFAULT_CAP_GB,
      agentTranscriptMaxAgeDays: AgentTranscriptStorageSettingsNormalizer.DEFAULT_MAX_AGE_DAYS,
    };
  }

  normalize(input: { agentTranscriptCapGb?: unknown; agentTranscriptMaxAgeDays?: unknown }): AgentTranscriptStorageSettings {
    return {
      agentTranscriptCapGb:      this.normalizeCapGb(input.agentTranscriptCapGb),
      agentTranscriptMaxAgeDays: this.normalizeMaxAgeDays(input.agentTranscriptMaxAgeDays),
    };
  }

  normalizeCapGb(value: unknown): number | null {
    if (value === null) return null;
    if (typeof value === 'string' && ['none', 'no-cap', 'null', 'off'].includes(value.trim().toLowerCase())) return null;
    const parsed = this.toNumber(value);
    if (parsed === null || parsed <= 0) return AgentTranscriptStorageSettingsNormalizer.DEFAULT_CAP_GB;
    const clamped = Math.min(AgentTranscriptStorageSettingsNormalizer.MAX_CAP_GB, Math.max(AgentTranscriptStorageSettingsNormalizer.MIN_CAP_GB, parsed));
    return Math.round(clamped * 100) / 100;
  }

  normalizeMaxAgeDays(value: unknown): number {
    const parsed = this.toNumber(value);
    if (parsed === null || parsed <= 0) return AgentTranscriptStorageSettingsNormalizer.DEFAULT_MAX_AGE_DAYS;
    return Math.min(AgentTranscriptStorageSettingsNormalizer.MAX_MAX_AGE_DAYS, Math.max(AgentTranscriptStorageSettingsNormalizer.MIN_MAX_AGE_DAYS, Math.round(parsed)));
  }

  capBytes(capGb: number | null): number | null {
    return capGb === null ? null : Math.floor(capGb * AgentTranscriptStorageSettingsNormalizer.BYTES_PER_GB);
  }

  private toNumber(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string' && /^\s*[+-]?(\d+(\.\d+)?|\.\d+)\s*$/.test(value)) return Number(value);
    return null;
  }
}
