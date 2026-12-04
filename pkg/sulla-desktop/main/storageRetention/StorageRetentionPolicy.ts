// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import path from 'node:path';

import paths from '@pkg/utils/paths';
import {
  STORAGE_RETENTION_CATEGORIES,
  type StorageRetentionCategory,
  type StorageRetentionCategoryPolicy,
  type StorageRetentionCategoryRunReceipt,
  type StorageRetentionCleanupSummary,
  type StorageRetentionDiskSnapshot,
  type StorageRetentionOperation,
  type StorageRetentionOperationStatus,
  type StorageRetentionPolicy,
  type StorageRetentionPressureTier,
  type StorageRetentionRunReceipt,
  type StorageRetentionTrigger,
} from './StorageRetentionContracts';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MAX_POLICY_BYTES = Number.MAX_SAFE_INTEGER;
const MAX_STATE_FILE_BYTES = 1_000_000;

const DEFAULT_CATEGORIES:Record<StorageRetentionCategory, StorageRetentionCategoryPolicy> = {
  'conversation-runtime': { automatic: false, maxAgeDays: 14, maxBytes: 8 * GiB },
  'conversation-logs':    { automatic: true, maxAgeDays: 7, maxBytes: 256 * MiB },
  'application-logs':     { automatic: true, maxAgeDays: 14, maxBytes: 512 * MiB },
  'agent-workspaces':     { automatic: true, maxAgeDays: 7, maxBytes: null },
  scratch:                { automatic: true, maxAgeDays: 2, maxBytes: 1 * GiB },
  'package-cache':        { automatic: true, maxAgeDays: 30, maxBytes: 2 * GiB },
  'provider-cli':         { automatic: true, maxAgeDays: 30, maxBytes: 2 * GiB },
  'docker-logs':          { automatic: false, maxAgeDays: null, maxBytes: null },
  'docker-images':        { automatic: true, maxAgeDays: 14, maxBytes: null },
  'buildkit-cache':       { automatic: true, maxAgeDays: 7, maxBytes: 4 * GiB },
  postgres:               { automatic: false, maxAgeDays: null, maxBytes: null },
};

export interface StorageRetentionState {
  version: 1;
  policy: StorageRetentionPolicy;
  lastRun: StorageRetentionRunReceipt | null;
}

export interface StorageRetentionStateRepository {
  read(): Promise<StorageRetentionState>;
  write(state: StorageRetentionState): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidAgeDays(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 3650);
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function isReasonCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value);
}

function isSafeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(value);
}

/** Validates every persisted or UI-supplied policy; unsafe values are rejected, never clamped. */
export class StorageRetentionPolicyValidator {
  defaultPolicy(): StorageRetentionPolicy {
    return { version: 1, categories: structuredClone(DEFAULT_CATEGORIES) };
  }

  validate(input: unknown): StorageRetentionPolicy {
    if (!isRecord(input) || input.version !== 1 || !isRecord(input.categories)) {
      throw new Error('Invalid storage-retention policy');
    }

    const providedCategories = Object.keys(input.categories).sort();
    const requiredCategories = [...STORAGE_RETENTION_CATEGORIES].sort();
    if (JSON.stringify(providedCategories) !== JSON.stringify(requiredCategories)) {
      throw new Error('Invalid storage-retention categories');
    }

    const categories = {} as Record<StorageRetentionCategory, StorageRetentionCategoryPolicy>;
    for (const category of STORAGE_RETENTION_CATEGORIES) {
      const value = input.categories[category];
      if (!isRecord(value)
        || Object.keys(value).sort().join(',') !== 'automatic,maxAgeDays,maxBytes'
        || typeof value.automatic !== 'boolean'
        || !isValidAgeDays(value.maxAgeDays)
        || !(value.maxBytes === null || (isSafeNonNegativeInteger(value.maxBytes) && value.maxBytes <= MAX_POLICY_BYTES))) {
        throw new Error('Invalid storage-retention category policy');
      }
      categories[category] = {
        automatic: value.automatic,
        maxAgeDays: value.maxAgeDays as number | null,
        maxBytes:   value.maxBytes as number | null,
      };
    }

    return { version: 1, categories };
  }
}

/** Reconstructs only known, path-free receipt fields from disk. */
export class StorageRetentionReceiptValidator {
  validate(input: unknown): StorageRetentionRunReceipt | null {
    if (input === null) return null;
    if (!isRecord(input)
      || !isSafeIdentifier(input.runId)
      || !this.isTrigger(input.trigger)
      || !isIsoDate(input.startedAt)
      || !(input.finishedAt === undefined || isIsoDate(input.finishedAt))
      || !this.isRunStatus(input.status)
      || !this.isPressureTier(input.pressureTier)
      || !this.validateDisk(input.disk)
      || !isRecord(input.categories)
      || !isRecord(input.adapterCursors)
      || !(input.fairnessCursor === null || (STORAGE_RETENTION_CATEGORIES as readonly unknown[]).includes(input.fairnessCursor))
      || !Array.isArray(input.cleanupSummary)
      || (input.failureCode !== undefined && !isReasonCode(input.failureCode))) {
      throw new Error('Invalid storage-retention receipt');
    }

    const categories:StorageRetentionRunReceipt['categories'] = {};
    for (const [rawCategory, rawReceipt] of Object.entries(input.categories)) {
      if (!(STORAGE_RETENTION_CATEGORIES as readonly string[]).includes(rawCategory)) throw new Error('Invalid storage-retention receipt category');
      categories[rawCategory as StorageRetentionCategory] = this.validateCategoryRun(rawReceipt);
    }
    const adapterCursors:StorageRetentionRunReceipt['adapterCursors'] = {};
    for (const [rawCategory, rawCursor] of Object.entries(input.adapterCursors)) {
      if (!(STORAGE_RETENTION_CATEGORIES as readonly string[]).includes(rawCategory)
        || typeof rawCursor !== 'string' || !/^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(rawCursor)) {
        throw new Error('Invalid storage-retention adapter cursor');
      }
      adapterCursors[rawCategory as StorageRetentionCategory] = rawCursor;
    }
    const cleanupSummary = input.cleanupSummary.map(item => this.validateCleanupSummary(item));

    return {
      runId:         input.runId,
      trigger:       input.trigger,
      startedAt:     input.startedAt,
      ...(input.finishedAt ? { finishedAt: input.finishedAt } : {}),
      status:        input.status,
      pressureTier:  input.pressureTier,
      disk:          this.readDisk(input.disk),
      categories,
      fairnessCursor: input.fairnessCursor as StorageRetentionCategory | null,
      adapterCursors,
      cleanupSummary,
      ...(input.failureCode ? { failureCode: input.failureCode } : {}),
    };
  }

  private validateDisk(value: unknown): value is StorageRetentionDiskSnapshot {
    if (!isRecord(value)) return false;
    if (value.status === 'unknown') return value.totalBytes === null && value.freeBytes === null && value.usedPercent === null;
    return value.status === 'measured'
      && isSafeNonNegativeInteger(value.totalBytes)
      && isSafeNonNegativeInteger(value.freeBytes)
      && value.freeBytes <= value.totalBytes
      && typeof value.usedPercent === 'number' && Number.isFinite(value.usedPercent)
      && value.usedPercent >= 0 && value.usedPercent <= 100;
  }

  private readDisk(value: unknown): StorageRetentionDiskSnapshot {
    const disk = value as StorageRetentionDiskSnapshot;
    return { status: disk.status, totalBytes: disk.totalBytes, freeBytes: disk.freeBytes, usedPercent: disk.usedPercent };
  }

  private validateCategoryRun(value: unknown): StorageRetentionCategoryRunReceipt {
    if (!isRecord(value)
      || !['measured', 'partial', 'unknown', 'failed', 'skipped'].includes(String(value.status))
      || (value.adapterId !== undefined && (typeof value.adapterId !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(value.adapterId)))
      || (value.operation !== undefined && !this.isOperation(value.operation))
      || ((value.adapterId === undefined) !== (value.operation === undefined))
      || (value.blockerCode !== undefined && !isReasonCode(value.blockerCode))
      || (value.cleanupStatus !== undefined && !['not-requested', 'skipped', 'completed', 'partial', 'failed'].includes(String(value.cleanupStatus)))) {
      throw new Error('Invalid storage-retention category receipt');
    }
    const status = value.status as StorageRetentionCategoryRunReceipt['status'];
    const usage = value.usage === undefined ? undefined : this.validateUsage(value.usage);
    if (status === 'measured' && usage?.status !== 'measured') throw new Error('Invalid measured storage-retention usage');
    return {
      status,
      ...(typeof value.adapterId === 'string' ? { adapterId: value.adapterId } : {}),
      ...(value.operation ? { operation: value.operation as StorageRetentionOperation } : {}),
      ...(usage ? { usage } : {}),
      ...(value.blockerCode ? { blockerCode: value.blockerCode as string } : {}),
      ...(value.cleanupStatus ? { cleanupStatus: value.cleanupStatus as StorageRetentionCategoryRunReceipt['cleanupStatus'] } : {}),
    };
  }

  private validateUsage(input: unknown): NonNullable<StorageRetentionCategoryRunReceipt['usage']> {
    if (!isRecord(input)
      || !['measured', 'partial', 'unknown'].includes(String(input.status))
      || !(input.usedBytes === null || isSafeNonNegativeInteger(input.usedBytes))
      || !(input.safelyReclaimableBytes === null || isSafeNonNegativeInteger(input.safelyReclaimableBytes))
      || !(input.protectedBytes === null || isSafeNonNegativeInteger(input.protectedBytes))
      || !isIsoDate(input.observedAt)
      || !Array.isArray(input.blockers) || !input.blockers.every(isReasonCode)) {
      throw new Error('Invalid storage-retention usage');
    }
    if (input.usedBytes !== null
      && ((input.safelyReclaimableBytes !== null && input.safelyReclaimableBytes > input.usedBytes)
        || (input.protectedBytes !== null && input.protectedBytes > input.usedBytes))) {
      throw new Error('Storage-retention usage exceeds measured bytes');
    }
    return {
      status: input.status as NonNullable<StorageRetentionCategoryRunReceipt['usage']>['status'],
      usedBytes: input.usedBytes as number | null,
      safelyReclaimableBytes: input.safelyReclaimableBytes as number | null,
      protectedBytes: input.protectedBytes as number | null,
      observedAt: input.observedAt,
      blockers: [...input.blockers] as string[],
    };
  }

  private validateCleanupSummary(input: unknown): StorageRetentionCleanupSummary {
    if (!isRecord(input)
      || !(STORAGE_RETENTION_CATEGORIES as readonly unknown[]).includes(input.category)
      || typeof input.adapterId !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(input.adapterId)
      || !this.isOperation(input.operation)
      || !isSafeIdentifier(input.planId)
      || !this.isOperationStatus(input.status)
      || !isSafeNonNegativeInteger(input.targetCount)
      || !isSafeNonNegativeInteger(input.estimatedReclaimableBytes)
      || !isSafeNonNegativeInteger(input.removedBytes)
      || !(input.guestFreeSpaceDeltaBytes === null || (typeof input.guestFreeSpaceDeltaBytes === 'number' && Number.isSafeInteger(input.guestFreeSpaceDeltaBytes)))
      || !isSafeNonNegativeInteger(input.skippedCount)
      || !Array.isArray(input.blockerCodes) || !input.blockerCodes.every(isReasonCode)) {
      throw new Error('Invalid storage-retention cleanup receipt');
    }
    return {
      category: input.category as StorageRetentionCategory,
      adapterId: input.adapterId,
      operation: input.operation,
      planId: input.planId,
      status: input.status as StorageRetentionOperationStatus,
      targetCount: input.targetCount,
      estimatedReclaimableBytes: input.estimatedReclaimableBytes,
      removedBytes: input.removedBytes,
      guestFreeSpaceDeltaBytes: input.guestFreeSpaceDeltaBytes as number | null,
      skippedCount: input.skippedCount,
      blockerCodes: [...input.blockerCodes] as string[],
    };
  }

  private isOperation(value: unknown): value is StorageRetentionOperation {
    return ['storage-cleanup', 'conversation-runtime-owner-api', 'diagnostic-log-writer', 'docker-verified-image-tags',
      'buildkit-builder-cache', 'package-manager-cache-gc', 'provider-cli-version-prune', 'scratch-owner-api'].includes(String(value));
  }

  private isOperationStatus(value: unknown): value is StorageRetentionOperationStatus {
    return ['completed', 'partial', 'failed', 'blocked', 'expired', 'cancelled'].includes(String(value));
  }

  private isTrigger(value: unknown): value is StorageRetentionTrigger {
    return ['startup', 'hourly', 'disk-pressure', 'manual'].includes(String(value));
  }

  private isRunStatus(value: unknown): value is StorageRetentionRunReceipt['status'] {
    return ['running', 'completed', 'partial', 'failed', 'skipped-overlap'].includes(String(value));
  }

  private isPressureTier(value: unknown): value is StorageRetentionPressureTier {
    return ['normal', '80', '90', '95'].includes(String(value));
  }
}

/** Atomic app-local persistence for policy and the single latest path-free run summary. */
export class JsonStorageRetentionStateRepository implements StorageRetentionStateRepository {
  private serial: Promise<void> = Promise.resolve();

  constructor(
    private readonly file = path.join(paths.appHome, 'storage-retention', 'state.json'),
    private readonly policyValidator = new StorageRetentionPolicyValidator(),
    private readonly receiptValidator = new StorageRetentionReceiptValidator(),
  ) {}

  async read(): Promise<StorageRetentionState> {
    await this.serial;
    let content: string;
    try {
      const stat = await fs.stat(this.file);
      if (!stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) throw new Error('Storage-retention state file is invalid');
      content = await fs.readFile(this.file, 'utf8');
    } catch (error: any) {
      if (error?.code === 'ENOENT') return { version: 1, policy: this.policyValidator.defaultPolicy(), lastRun: null };
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      throw new Error('Storage-retention state is corrupt');
    }
    if (!isRecord(parsed) || parsed.version !== 1) throw new Error('Storage-retention state version is invalid');
    return {
      version: 1,
      policy: this.policyValidator.validate(parsed.policy),
      lastRun: this.receiptValidator.validate(parsed.lastRun),
    };
  }

  async write(state: StorageRetentionState): Promise<void> {
    const operation = this.serial.then(async() => {
      const validated:StorageRetentionState = {
        version: 1,
        policy: this.policyValidator.validate(state.policy),
        lastRun: this.receiptValidator.validate(state.lastRun),
      };
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const next = `${ this.file }.next`;
      await fs.writeFile(next, `${ JSON.stringify(validated, null, 2) }\n`, { mode: 0o600 });
      await fs.rename(next, this.file);
    });
    this.serial = operation.catch(() => undefined);
    await operation;
  }
}

/** In-memory repository for focused service tests and non-persistent consumers. */
export class MemoryStorageRetentionStateRepository implements StorageRetentionStateRepository {
  private state:StorageRetentionState;

  constructor(
    initial?: Partial<StorageRetentionState>,
    private readonly policyValidator = new StorageRetentionPolicyValidator(),
    private readonly receiptValidator = new StorageRetentionReceiptValidator(),
  ) {
    this.state = {
      version: 1,
      policy: this.policyValidator.validate(initial?.policy ?? this.policyValidator.defaultPolicy()),
      lastRun: this.receiptValidator.validate(initial?.lastRun ?? null),
    };
  }

  read(): Promise<StorageRetentionState> {
    return Promise.resolve(structuredClone(this.state));
  }

  write(state: StorageRetentionState): Promise<void> {
    this.state = {
      version: 1,
      policy: this.policyValidator.validate(state.policy),
      lastRun: this.receiptValidator.validate(state.lastRun),
    };
    return Promise.resolve();
  }
}
