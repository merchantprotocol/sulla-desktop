// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IpcHandleRegistrar } from '@pkg/main/startup/MainProcessIpcContext';
import {
  STORAGE_RETENTION_SETTINGS_CATEGORIES,
  type StorageRetentionCategoryPolicyView,
  type StorageRetentionCategoryRunView,
  type StorageRetentionCategoryStatusView,
  type StorageRetentionCategoryUsageView,
  type StorageRetentionLastReceiptView,
  type StorageRetentionPolicyUpdateInput,
  type StorageRetentionPolicyUpdateResult,
  type StorageRetentionSettingsCategory,
  type StorageRetentionSettingsOperation,
  type StorageRetentionStatusView,
} from '@pkg/shared/storageRetentionSettingsContract';

type StorageRetentionEngineCategoryPolicy = StorageRetentionCategoryPolicyView & { automatic: boolean };

export interface StorageRetentionEnginePolicy {
  version: 1;
  categories: Record<StorageRetentionSettingsCategory, StorageRetentionEngineCategoryPolicy>;
}

/** The narrow portion of the retention engine exposed to Settings IPC. */
export interface StorageRetentionSettingsPort {
  getState(): Promise<{ version: 1; policy: StorageRetentionEnginePolicy; lastRun: unknown | null }>;
  updatePolicy(input: unknown): Promise<StorageRetentionEnginePolicy>;
}

/** Registers only the path-free Settings read/update surface; it never exposes a cleanup command. */
export class StorageRetentionSettingsIpc {
  private updateSerial: Promise<void> = Promise.resolve();

  constructor(private readonly retention?: StorageRetentionSettingsPort) {}

  register(ipc: Pick<IpcHandleRegistrar, 'handle'>): void {
    ipc.handle('storage-retention:get-status', async() => this.getStatus());
    ipc.handle('storage-retention:update-policy', async(_event, input: unknown) => this.updatePolicy(input));
  }

  async getStatus(): Promise<StorageRetentionStatusView> {
    const state = await this.readState();
    if (!state) return this.unavailableStatus();

    const lastReceipt = this.projectReceipt(state.lastRun);
    const categories = {} as Record<StorageRetentionSettingsCategory, StorageRetentionCategoryStatusView>;
    for (const category of STORAGE_RETENTION_SETTINGS_CATEGORIES) {
      const policy = state.policy.categories[category];
      const lastRun = lastReceipt?.categories[category] ?? null;
      categories[category] = {
        automationStatus: !policy.automatic ? 'disabled' : lastRun?.operation ? 'enabled' : 'unavailable',
        policy: { maxAgeDays: policy.maxAgeDays, maxBytes: policy.maxBytes },
        usage: lastRun?.usage ?? this.unknownUsage(),
        lastRun,
      };
    }

    return { available: true, categories, lastReceipt };
  }

  updatePolicy(input: unknown): Promise<StorageRetentionPolicyUpdateResult> {
    const operation = this.updateSerial.then(() => this.applyPolicy(input));
    this.updateSerial = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async applyPolicy(input: unknown): Promise<StorageRetentionPolicyUpdateResult> {
    const port = this.retention;
    if (!port) return { ok: false, error: 'unavailable', status: this.unavailableStatus() };

    let patch: StorageRetentionPolicyUpdateInput;
    try {
      patch = this.parsePatch(input);
    } catch {
      return { ok: false, error: 'invalid-policy', status: await this.getStatus() };
    }

    const state = await this.readState();
    if (!state) return { ok: false, error: 'unavailable', status: this.unavailableStatus() };

    const policy = this.mergePolicy(state.policy, patch);
    try {
      await port.updatePolicy(policy);
      const status = await this.getStatus();
      if (!status.available) {
        return { ok: false, error: 'unavailable', status };
      }
      if (!this.patchWasApplied(status, patch)) return { ok: false, error: 'update-failed', status };
      return { ok: true, status };
    } catch {
      return { ok: false, error: 'update-failed', status: await this.getStatus() };
    }
  }

  private async readState(): Promise<{ version: 1; policy: StorageRetentionEnginePolicy; lastRun: unknown | null } | undefined> {
    if (!this.retention) return undefined;
    try {
      const input: unknown = await this.retention.getState();
      if (!this.isRecord(input) || input.version !== 1 || !Object.prototype.hasOwnProperty.call(input, 'lastRun')) return undefined;
      if (!this.isRecord(input.policy) || input.policy.version !== 1 || !this.isRecord(input.policy.categories)) return undefined;

      const names = Object.keys(input.policy.categories).sort();
      const expected = [...STORAGE_RETENTION_SETTINGS_CATEGORIES].sort();
      if (names.length !== expected.length || names.some((name, index) => name !== expected[index])) return undefined;

      const categories = {} as StorageRetentionEnginePolicy['categories'];
      for (const category of STORAGE_RETENTION_SETTINGS_CATEGORIES) {
        const value = input.policy.categories[category];
        if (!this.isRecord(value)
          || Object.keys(value).sort().join(',') !== 'automatic,maxAgeDays,maxBytes'
          || typeof value.automatic !== 'boolean'
          || !this.isStoredAge(value.maxAgeDays)
          || !this.isStoredBytes(value.maxBytes)) return undefined;
        categories[category] = {
          automatic: value.automatic,
          maxAgeDays: value.maxAgeDays,
          maxBytes: value.maxBytes,
        };
      }

      return {
        version: 1,
        policy: { version: 1, categories },
        lastRun: input.lastRun,
      };
    } catch {
      return undefined;
    }
  }

  private parsePatch(input: unknown): StorageRetentionPolicyUpdateInput {
    if (!this.isRecord(input) || Object.keys(input).join(',') !== 'categories' || !this.isRecord(input.categories)) {
      throw new Error('invalid policy');
    }

    const names = Object.keys(input.categories);
    if (names.length === 0) throw new Error('empty policy');

    const categories: StorageRetentionPolicyUpdateInput['categories'] = {};
    for (const name of names) {
      if (!(STORAGE_RETENTION_SETTINGS_CATEGORIES as readonly string[]).includes(name)) throw new Error('unknown category');
      const value = input.categories[name];
      if (!this.isRecord(value)) throw new Error('invalid category policy');
      const keys = Object.keys(value);
      if (keys.length === 0 || keys.some(key => key !== 'maxAgeDays' && key !== 'maxBytes')) throw new Error('unsupported policy field');

      const patch: { maxAgeDays?: number; maxBytes?: number } = {};
      if (Object.prototype.hasOwnProperty.call(value, 'maxAgeDays')) {
        if (!this.isEditableAge(value.maxAgeDays)) throw new Error('invalid max age');
        patch.maxAgeDays = value.maxAgeDays;
      }
      if (Object.prototype.hasOwnProperty.call(value, 'maxBytes')) {
        if (!this.isEditableBytes(value.maxBytes)) throw new Error('invalid max bytes');
        patch.maxBytes = value.maxBytes;
      }
      categories[name as StorageRetentionSettingsCategory] = patch;
    }

    return { categories };
  }

  private mergePolicy(
    current: StorageRetentionEnginePolicy,
    patch: StorageRetentionPolicyUpdateInput,
  ): StorageRetentionEnginePolicy {
    const categories = {} as StorageRetentionEnginePolicy['categories'];
    for (const category of STORAGE_RETENTION_SETTINGS_CATEGORIES) {
      const policy = current.categories[category];
      const update = patch.categories[category];
      categories[category] = {
        automatic: policy.automatic,
        maxAgeDays: update && Object.prototype.hasOwnProperty.call(update, 'maxAgeDays') ? update.maxAgeDays! : policy.maxAgeDays,
        maxBytes: update && Object.prototype.hasOwnProperty.call(update, 'maxBytes') ? update.maxBytes! : policy.maxBytes,
      };
    }
    return { version: 1, categories };
  }

  private patchWasApplied(status: StorageRetentionStatusView, patch: StorageRetentionPolicyUpdateInput): boolean {
    for (const category of STORAGE_RETENTION_SETTINGS_CATEGORIES) {
      const update = patch.categories[category];
      if (!update) continue;
      const policy = status.categories[category]?.policy;
      if (!policy) return false;
      if (Object.prototype.hasOwnProperty.call(update, 'maxAgeDays') && policy.maxAgeDays !== update.maxAgeDays) return false;
      if (Object.prototype.hasOwnProperty.call(update, 'maxBytes') && policy.maxBytes !== update.maxBytes) return false;
    }
    return true;
  }

  private unavailableStatus(): StorageRetentionStatusView {
    const categories = {} as Record<StorageRetentionSettingsCategory, StorageRetentionCategoryStatusView>;
    for (const category of STORAGE_RETENTION_SETTINGS_CATEGORIES) {
      categories[category] = {
        automationStatus: 'unavailable',
        policy: null,
        usage: this.unknownUsage(),
        lastRun: null,
      };
    }
    return { available: false, categories, lastReceipt: null };
  }

  private unknownUsage(): StorageRetentionCategoryUsageView {
    return { status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, observedAt: null, blockers: [] };
  }

  private projectReceipt(input: unknown): StorageRetentionLastReceiptView | null {
    if (!this.isRecord(input)
      || !this.isIsoDate(input.startedAt)
      || !(input.finishedAt === undefined || this.isIsoDate(input.finishedAt))
      || !['startup', 'hourly', 'disk-pressure', 'manual'].includes(String(input.trigger))
      || !['running', 'completed', 'partial', 'failed', 'skipped-overlap'].includes(String(input.status))
      || !['normal', '80', '90', '95'].includes(String(input.pressureTier))) return null;

    const disk = this.projectDisk(input.disk);
    const categories: StorageRetentionLastReceiptView['categories'] = {};
    if (this.isRecord(input.categories)) {
      for (const [name, category] of Object.entries(input.categories)) {
        if (!(STORAGE_RETENTION_SETTINGS_CATEGORIES as readonly string[]).includes(name)) continue;
        const run = this.projectCategoryRun(category);
        if (run) categories[name as StorageRetentionSettingsCategory] = run;
      }
    }

    const cleanupSummary: StorageRetentionLastReceiptView['cleanupSummary'] = [];
    if (Array.isArray(input.cleanupSummary)) {
      for (const item of input.cleanupSummary) {
        const summary = this.projectCleanupSummary(item);
        if (summary) cleanupSummary.push(summary);
      }
    }

    return {
      startedAt: input.startedAt,
      ...(typeof input.finishedAt === 'string' ? { finishedAt: input.finishedAt } : {}),
      trigger: input.trigger as StorageRetentionLastReceiptView['trigger'],
      status: input.status as StorageRetentionLastReceiptView['status'],
      pressureTier: input.pressureTier as StorageRetentionLastReceiptView['pressureTier'],
      disk,
      categories,
      cleanupSummary,
      ...(this.isReasonCode(input.failureCode) ? { failureCode: input.failureCode } : {}),
    };
  }

  private projectCategoryRun(input: unknown): StorageRetentionCategoryRunView | undefined {
    if (!this.isRecord(input) || !['measured', 'partial', 'unknown', 'failed', 'skipped'].includes(String(input.status))) return undefined;

    const operation = this.isAdapterId(input.adapterId) && this.isOperation(input.operation) ? input.operation : undefined;
    const usage = this.projectUsage(input.usage);
    return {
      status: input.status as StorageRetentionCategoryRunView['status'],
      ...(operation ? { operation } : {}),
      ...(['not-requested', 'skipped', 'completed', 'partial', 'failed'].includes(String(input.cleanupStatus))
        ? { cleanupStatus: input.cleanupStatus as NonNullable<StorageRetentionCategoryRunView['cleanupStatus']> }
        : {}),
      ...(this.isReasonCode(input.blockerCode) ? { blockerCode: input.blockerCode } : {}),
      ...(usage ? { usage } : {}),
    };
  }

  private projectUsage(input: unknown): StorageRetentionCategoryUsageView | undefined {
    if (!this.isRecord(input)
      || !['measured', 'partial', 'unknown'].includes(String(input.status))
      || !this.isNullableStoredBytes(input.usedBytes)
      || !this.isNullableStoredBytes(input.safelyReclaimableBytes)
      || !this.isNullableStoredBytes(input.protectedBytes)
      || !this.isIsoDate(input.observedAt)
      || !Array.isArray(input.blockers)
      || !input.blockers.every(code => this.isReasonCode(code))) return undefined;

    if (input.usedBytes !== null
      && ((input.safelyReclaimableBytes !== null && input.safelyReclaimableBytes > input.usedBytes)
        || (input.protectedBytes !== null && input.protectedBytes > input.usedBytes))) return undefined;

    return {
      status: input.status as StorageRetentionCategoryUsageView['status'],
      usedBytes: input.usedBytes,
      safelyReclaimableBytes: input.safelyReclaimableBytes,
      protectedBytes: input.protectedBytes,
      observedAt: input.observedAt,
      blockers: [...input.blockers],
    };
  }

  private projectDisk(input: unknown): StorageRetentionLastReceiptView['disk'] {
    const unknown = { status: 'unknown' as const, totalBytes: null, freeBytes: null, usedPercent: null };
    if (!this.isRecord(input)) return unknown;
    if (input.status === 'unknown') return unknown;
    if (input.status !== 'measured'
      || !this.isEditableBytes(input.totalBytes)
      || !this.isEditableBytes(input.freeBytes)
      || input.freeBytes > input.totalBytes
      || typeof input.usedPercent !== 'number'
      || !Number.isFinite(input.usedPercent)
      || input.usedPercent < 0 || input.usedPercent > 100) return unknown;
    return { status: 'measured', totalBytes: input.totalBytes, freeBytes: input.freeBytes, usedPercent: input.usedPercent };
  }

  private projectCleanupSummary(input: unknown): StorageRetentionLastReceiptView['cleanupSummary'][number] | undefined {
    if (!this.isRecord(input)
      || !(STORAGE_RETENTION_SETTINGS_CATEGORIES as readonly unknown[]).includes(input.category)
      || !this.isOperation(input.operation)
      || !['completed', 'partial', 'failed', 'blocked', 'expired', 'cancelled'].includes(String(input.status))
      || !this.isEditableBytes(input.targetCount)
      || !this.isEditableBytes(input.estimatedReclaimableBytes)
      || !this.isEditableBytes(input.removedBytes)
      || !(input.guestFreeSpaceDeltaBytes === null || this.isSafeInteger(input.guestFreeSpaceDeltaBytes))
      || !this.isEditableBytes(input.skippedCount)
      || !Array.isArray(input.blockerCodes)
      || !input.blockerCodes.every(code => this.isReasonCode(code))) return undefined;

    return {
      category: input.category as StorageRetentionSettingsCategory,
      operation: input.operation,
      status: input.status as StorageRetentionLastReceiptView['cleanupSummary'][number]['status'],
      targetCount: input.targetCount,
      estimatedReclaimableBytes: input.estimatedReclaimableBytes,
      removedBytes: input.removedBytes,
      guestFreeSpaceDeltaBytes: input.guestFreeSpaceDeltaBytes,
      skippedCount: input.skippedCount,
      blockerCodes: [...input.blockerCodes],
    };
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  private isEditableAge(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 3650;
  }

  private isEditableBytes(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  private isStoredAge(value: unknown): value is number | null {
    return value === null || this.isEditableAge(value);
  }

  private isStoredBytes(value: unknown): value is number | null {
    return value === null || this.isEditableBytes(value);
  }

  private isNullableStoredBytes(value: unknown): value is number | null {
    return value === null || this.isEditableBytes(value);
  }

  private isSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value);
  }

  private isIsoDate(value: unknown): value is string {
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  }

  private isReasonCode(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value);
  }

  private isAdapterId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,63}$/i.test(value);
  }

  private isOperation(value: unknown): value is StorageRetentionSettingsOperation {
    return [
      'storage-cleanup',
      'diagnostic-log-writer',
      'docker-verified-image-tags',
      'buildkit-builder-cache',
      'package-manager-cache-gc',
      'provider-cli-version-prune',
      'scratch-owner-api',
    ].includes(String(value));
  }
}
