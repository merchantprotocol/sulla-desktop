// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  StorageCleanupInventory,
  StorageCleanupTarget,
} from '@pkg/main/storageCleanup/StorageCleanupService';
import type {
  StorageRetentionAdapterContext,
  StorageRetentionCategoryAdapter,
  StorageRetentionCategoryUsage,
  StorageRetentionCleanupAuthority,
  StorageRetentionPlan,
  StorageRetentionStorageCleanupPlan,
} from './StorageRetentionContracts';

const DAY_MS = 24 * 60 * 60 * 1000;
const PLAN_TTL_MS = 5 * 60 * 1000;
const SAFE_IDENTIFIER = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;

type StorageCleanupRetentionCategory = 'agent-workspaces' | 'conversation-runtime';

/** Shares one path-bearing inventory in memory across cleanup categories in the same pass. */
export class StorageCleanupRetentionInventoryReader {
  private signal: AbortSignal | undefined;
  private inventory: Promise<StorageCleanupInventory> | undefined;

  constructor(
    private readonly cleanup: StorageRetentionCleanupAuthority,
    private readonly now: () => Date,
  ) {}

  read(context: StorageRetentionAdapterContext): Promise<StorageCleanupInventory> {
    if (context.signal.aborted || this.now().getTime() >= context.deadlineAt) {
      return Promise.reject(new Error('Storage-retention pass budget exhausted'));
    }
    if (this.signal !== context.signal) {
      this.signal = context.signal;
      this.inventory = this.cleanup.inventory();
    }
    return this.inventory!;
  }
}

/** Adapts the existing, ownership-verifying StorageCleanupService without exposing Git or paths. */
export class StorageCleanupRetentionAdapter implements StorageRetentionCategoryAdapter {
  readonly adapterId: string;
  readonly operation = 'storage-cleanup' as const;

  constructor(
    readonly category: StorageCleanupRetentionCategory,
    private readonly cleanup: StorageRetentionCleanupAuthority,
    private readonly inventoryReader: StorageCleanupRetentionInventoryReader,
    private readonly now: () => Date,
  ) {
    this.adapterId = `storage-cleanup-${ category }`;
  }

  async inspect(context: StorageRetentionAdapterContext): Promise<StorageRetentionCategoryUsage> {
    const inventory = await this.inventoryReader.read(context);
    return this.usage(inventory);
  }

  async plan(
    context: StorageRetentionAdapterContext,
    inspectedUsage: StorageRetentionCategoryUsage,
  ): Promise<StorageRetentionPlan | undefined> {
    if (this.expired(context) || !context.policy.automatic
      || inspectedUsage.status !== 'measured'
      || inspectedUsage.usedBytes === null
      || inspectedUsage.safelyReclaimableBytes === null
      || inspectedUsage.safelyReclaimableBytes === 0
      || (context.policy.maxAgeDays === null && context.policy.maxBytes === null)) return undefined;

    // Planning uses a fresh authority view. Execution is still exclusively delegated to the
    // coordinator, which calls StorageCleanupService.plan again immediately before execute.
    const inventory = await this.cleanup.inventory();
    if (this.expired(context) || !this.isCompleteInventory(inventory)) return undefined;
    const usage = this.usage(inventory);
    if (usage.status !== 'measured' || usage.usedBytes === null || usage.safelyReclaimableBytes === null) return undefined;

    const now = this.now();
    const cutoff = context.policy.maxAgeDays === null
      ? undefined
      : now.getTime() - context.policy.maxAgeDays * DAY_MS;
    const sizeExcess = context.policy.maxBytes === null
      ? 0
      : Math.max(0, usage.usedBytes - context.policy.maxBytes);
    if (sizeExcess === 0 && cutoff === undefined) return undefined;

    const candidates = this.categoryTargets(inventory).filter(target =>
      target.selectable
      && target.measurement === 'measured'
      && target.allocatedBytes !== null
      && target.recoverableBytes !== null
      && target.recoverableBytes > 0
      && SAFE_IDENTIFIER.test(target.id));
    candidates.sort((left, right) => this.activityTime(left) - this.activityTime(right)
      || (right.recoverableBytes ?? 0) - (left.recoverableBytes ?? 0));

    const selected:StorageCleanupTarget[] = [];
    let selectedBytes = 0;
    const ids = new Set<string>();
    for (const candidate of candidates) {
      if (this.expired(context) || selected.length >= context.maxCandidates) break;
      const activity = candidate.lastActivityAt === null ? Number.POSITIVE_INFINITY : Date.parse(candidate.lastActivityAt);
      const oldEnough = cutoff !== undefined && Number.isFinite(activity) && activity <= cutoff;
      const neededForSize = sizeExcess > selectedBytes;
      if (!oldEnough && !neededForSize) continue;
      if (ids.has(candidate.id)) continue;
      const total = selectedBytes + candidate.recoverableBytes!;
      if (!Number.isSafeInteger(total)) return undefined;
      ids.add(candidate.id);
      selected.push(candidate);
      selectedBytes = total;
    }

    if (selected.length === 0) return undefined;
    const createdAt = this.now();
    const plan:StorageRetentionStorageCleanupPlan = {
      adapterId: this.adapterId,
      category: this.category,
      operation: this.operation,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + PLAN_TTL_MS).toISOString(),
      targetIds: selected.map(target => target.id),
      estimatedReclaimableBytes: selectedBytes,
    };
    return plan;
  }

  private usage(inventory: StorageCleanupInventory): StorageRetentionCategoryUsage {
    const observedAt = this.safeObservedAt(inventory.generatedAt);
    if (!this.isCompleteInventory(inventory)) {
      const blockers = ['storage-cleanup-inventory-incomplete'];
      if (!inventory.authorityAvailable) blockers.push('storage-cleanup-authority-unavailable');
      if (!inventory.runtimeAvailable) blockers.push('storage-cleanup-runtime-unavailable');
      return {
        status: 'unknown', usedBytes: null, safelyReclaimableBytes: null,
        protectedBytes: null, observedAt, blockers,
      };
    }

    const targets = this.categoryTargets(inventory);
    if (!targets.every(target => target.measurement === 'measured'
      && this.safeBytes(target.allocatedBytes)
      && this.safeBytes(target.recoverableBytes))) {
      return {
        status: 'partial', usedBytes: null, safelyReclaimableBytes: null,
        protectedBytes: null, observedAt, blockers: ['storage-cleanup-unmeasured-target'],
      };
    }

    const usedBytes = this.sum(targets.map(target => target.allocatedBytes!));
    const safelyReclaimableBytes = this.sum(targets.filter(target => target.selectable).map(target => target.recoverableBytes!));
    if (usedBytes === undefined || safelyReclaimableBytes === undefined || safelyReclaimableBytes > usedBytes) {
      return {
        status: 'unknown', usedBytes: null, safelyReclaimableBytes: null,
        protectedBytes: null, observedAt, blockers: ['storage-cleanup-invalid-accounting'],
      };
    }
    return {
      status: 'measured',
      usedBytes,
      safelyReclaimableBytes,
      protectedBytes: usedBytes - safelyReclaimableBytes,
      observedAt,
      blockers: [],
    };
  }

  private categoryTargets(inventory: StorageCleanupInventory): StorageCleanupTarget[] {
    const source = this.category === 'agent-workspaces' ? 'agent' : 'conversation-child';
    return inventory.targets.filter(target => target.source === source);
  }

  private isCompleteInventory(inventory: StorageCleanupInventory): boolean {
    return inventory.status === 'ready' && inventory.authorityAvailable && inventory.runtimeAvailable;
  }

  private activityTime(target: StorageCleanupTarget): number {
    if (target.lastActivityAt === null) return Number.POSITIVE_INFINITY;
    const time = Date.parse(target.lastActivityAt);
    return Number.isFinite(time) ? time : Number.POSITIVE_INFINITY;
  }

  private safeObservedAt(value: string): string {
    const time = Date.parse(value);
    return Number.isFinite(time) ? new Date(time).toISOString() : this.now().toISOString();
  }

  private sum(values: number[]): number | undefined {
    let total = 0;
    for (const value of values) {
      total += value;
      if (!Number.isSafeInteger(total)) return undefined;
    }
    return total;
  }

  private safeBytes(value: number | null): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  private expired(context: StorageRetentionAdapterContext): boolean {
    return context.signal.aborted || this.now().getTime() >= context.deadlineAt;
  }
}
