// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  STORAGE_RETENTION_CATEGORIES,
  type StorageRetentionAdapterContext,
  type StorageRetentionCategoryAdapter,
  type StorageRetentionCategoryUsage,
  type StorageRetentionCleanupSummary,
  type StorageRetentionCategoryPolicy,
  type StorageRetentionDiskSnapshot,
  type StorageRetentionOwnerOperationPlan,
  type StorageRetentionPlan,
  type StorageRetentionPressureTier,
  type StorageRetentionRunReceipt,
  type StorageRetentionTrigger,
} from './StorageRetentionContracts';
import { StorageRetentionAdapterRegistry } from './StorageRetentionAdapterRegistry';
import type { StorageRetentionServiceDependencies } from './StorageRetentionService';
import { StorageRetentionPlanExecutor } from './StorageRetentionPlanExecutor';
import {
  StorageRetentionPressureController,
  type StorageRetentionPressureObservation,
} from './StorageRetentionPressureController';
import { StorageRetentionDiskHealthReader } from './StorageRetentionDiskHealthReader';
import { StorageRetentionReceiptFactory } from './StorageRetentionReceiptFactory';
import { StorageRetentionStateManager } from './StorageRetentionStateManager';
import { StorageRetentionReceiptValidator, type StorageRetentionState } from './StorageRetentionPolicy';

const MAX_CANDIDATES_PER_PASS = 30;
const MAX_PLANS_PER_PASS = 30;
const MAX_ADAPTERS_PER_PASS = STORAGE_RETENTION_CATEGORIES.length;

export const STORAGE_RETENTION_MAX_PASS_DURATION_MS = 50 * 60 * 1000;

/** Runs one measured, fair, deadline-bounded pass over the closed adapter set. */
export class StorageRetentionPassRunner {
  private readonly receiptValidator = new StorageRetentionReceiptValidator();
  private readonly diskHealth: StorageRetentionDiskHealthReader;
  private readonly receipts: StorageRetentionReceiptFactory;

  constructor(
    private readonly dependencies: StorageRetentionServiceDependencies,
    private readonly adapters: StorageRetentionAdapterRegistry,
    private readonly pressure: StorageRetentionPressureController,
    private readonly state: StorageRetentionStateManager,
    private readonly plans: StorageRetentionPlanExecutor,
  ) {
    this.diskHealth = new StorageRetentionDiskHealthReader(dependencies.readDiskHealth);
    this.receipts = new StorageRetentionReceiptFactory(
      dependencies.now, dependencies.randomId, pressure, adapters, this.diskHealth,
    );
  }

  async observePressure(): Promise<{ disk: StorageRetentionDiskSnapshot; observation: StorageRetentionPressureObservation }> {
    const disk = await this.diskHealth.read();
    return { disk, observation: this.pressure.observe(disk, this.dependencies.now().getTime()) };
  }

  async run(
    trigger: StorageRetentionTrigger,
    suppliedDisk?: StorageRetentionDiskSnapshot,
    suppliedTier?: StorageRetentionPressureTier,
    started = this.dependencies.now(),
    controller = new AbortController(),
    deadlineAt = started.getTime() + STORAGE_RETENTION_MAX_PASS_DURATION_MS,
  ): Promise<StorageRetentionRunReceipt> {
    const startedAt = started.toISOString();
    const disk = suppliedDisk ?? await this.diskHealth.read();
    let state:StorageRetentionState;
    try {
      state = await this.state.read();
    } catch {
      return this.receipts.failed(trigger, startedAt, disk, 'state-unavailable');
    }

    this.pressure.restoreCooldown(state.lastRun);
    const pressureTier = suppliedTier ?? this.pressure.observe(disk, started.getTime()).tier;
    const receipt:StorageRetentionRunReceipt = {
      runId: this.dependencies.randomId(),
      trigger,
      startedAt,
      status: 'running',
      pressureTier,
      disk,
      categories: {},
      fairnessCursor: state.lastRun?.fairnessCursor ?? null,
      adapterCursors: { ...(state.lastRun?.adapterCursors ?? {}) },
      cleanupSummary: [],
    };

    try {
      if (state.lastRun?.status === 'running') {
        const interrupted = {
          ...state.lastRun,
          status: 'partial' as const,
          finishedAt: startedAt,
          failureCode: 'previous-run-interrupted',
        };
        await this.state.update(current => ({ ...current, lastRun: interrupted }));
      }
      await this.state.update(current => ({ ...current, lastRun: receipt }));
    } catch {
      return this.receipts.failed(trigger, startedAt, disk, 'state-write-failed', pressureTier);
    }

    const orderedAdapters = this.adapters.ordered(pressureTier, receipt.fairnessCursor);
    let hadFailure = false;
    let incomplete = this.receipts.markUnavailableCategories(receipt, state.policy.categories);
    const selectedAdapters = orderedAdapters.slice(0, MAX_ADAPTERS_PER_PASS);

    for (let index = 0; index < selectedAdapters.length; index += 1) {
      const adapter = selectedAdapters[index];
      receipt.fairnessCursor = adapter.category;
      if (this.passExpired(controller.signal, deadlineAt)) {
        incomplete = true;
        for (const skipped of selectedAdapters.slice(index)) {
          receipt.categories[skipped.category] = {
            status: 'skipped', adapterId: skipped.adapterId, operation: skipped.operation,
            blockerCode: 'pass-budget-exhausted', cleanupStatus: 'skipped',
          };
        }
        break;
      }

      const categoryPolicy = state.policy.categories[adapter.category];
      const context = this.context(categoryPolicy, pressureTier, disk, deadlineAt, controller.signal,
        MAX_CANDIDATES_PER_PASS, receipt.adapterCursors[adapter.category] ?? null);
      try {
        const usage = this.plans.validateUsage(await adapter.inspect(context));
        if (this.passExpired(controller.signal, deadlineAt)) {
          receipt.categories[adapter.category] = {
            status: 'skipped', adapterId: adapter.adapterId, operation: adapter.operation,
            blockerCode: 'pass-budget-exhausted', cleanupStatus: 'skipped',
          };
          incomplete = true;
          continue;
        }
        receipt.categories[adapter.category] = {
          status: usage.status, adapterId: adapter.adapterId, operation: adapter.operation,
          usage, cleanupStatus: 'not-requested',
        };
        if (usage.status !== 'measured') incomplete = true;
      } catch {
        if (this.passExpired(controller.signal, deadlineAt)) {
          incomplete = true;
          receipt.categories[adapter.category] = {
            status: 'skipped', adapterId: adapter.adapterId, operation: adapter.operation,
            blockerCode: 'pass-budget-exhausted', cleanupStatus: 'skipped',
          };
        } else {
          hadFailure = true;
          receipt.categories[adapter.category] = {
            status: 'failed', adapterId: adapter.adapterId, operation: adapter.operation,
            blockerCode: 'category-inspection-failed', cleanupStatus: 'skipped',
          };
        }
      }
    }

    let remainingCandidates = MAX_CANDIDATES_PER_PASS;
    let plansExecuted = 0;
    for (const adapter of selectedAdapters) {
      if (this.passExpired(controller.signal, deadlineAt)) {
        incomplete = true;
        break;
      }
      const categoryReceipt = receipt.categories[adapter.category];
      if (!categoryReceipt || categoryReceipt.status !== 'measured' || !categoryReceipt.usage) continue;
      receipt.fairnessCursor = adapter.category;
      const categoryPolicy = state.policy.categories[adapter.category];
      if (!this.categoryPolicyAllowsCleanup(categoryPolicy, categoryReceipt.usage, disk, controller.signal, deadlineAt)) {
        categoryReceipt.cleanupStatus = categoryPolicy.automatic ? 'skipped' : 'not-requested';
        if (categoryPolicy.automatic && disk.status === 'unknown') categoryReceipt.blockerCode = 'disk-usage-unknown';
        if (categoryPolicy.automatic && categoryReceipt.usage.safelyReclaimableBytes === null) categoryReceipt.blockerCode = 'reclaimable-usage-unknown';
        continue;
      }

      let cursor = receipt.adapterCursors[adapter.category] ?? null;
      let previousCursor = cursor;
      while (remainingCandidates > 0 && plansExecuted < MAX_PLANS_PER_PASS) {
        if (this.passExpired(controller.signal, deadlineAt)) {
          categoryReceipt.cleanupStatus = 'skipped';
          categoryReceipt.blockerCode = 'pass-budget-exhausted';
          incomplete = true;
          break;
        }
        const context = this.context(categoryPolicy, pressureTier, disk, deadlineAt, controller.signal, remainingCandidates, cursor);
        try {
          const plan = await adapter.plan(context, categoryReceipt.usage);
          if (this.passExpired(controller.signal, deadlineAt)) {
            categoryReceipt.cleanupStatus = 'skipped';
            categoryReceipt.blockerCode = 'pass-budget-exhausted';
            incomplete = true;
            break;
          }
          if (!plan) break;
          if (!this.plans.isValidPlan(plan, adapter, started.getTime(), deadlineAt, remainingCandidates)) {
            categoryReceipt.cleanupStatus = 'skipped';
            categoryReceipt.blockerCode = 'invalid-or-over-budget-plan';
            incomplete = true;
            break;
          }
          if (this.passExpired(controller.signal, deadlineAt)) {
            categoryReceipt.cleanupStatus = 'skipped';
            categoryReceipt.blockerCode = 'pass-budget-exhausted';
            incomplete = true;
            break;
          }

          const result = await this.execute(adapter, plan, context);
          if (!result) {
            categoryReceipt.cleanupStatus = 'skipped';
            categoryReceipt.blockerCode = 'pass-budget-exhausted';
            incomplete = true;
            break;
          }
          if (this.passExpired(controller.signal, deadlineAt)) {
            categoryReceipt.blockerCode = 'pass-budget-exhausted';
            incomplete = true;
          }
          receipt.cleanupSummary.push(result.summary);
          remainingCandidates -= result.summary.targetCount;
          plansExecuted += 1;
          categoryReceipt.cleanupStatus = result.summary.status === 'completed' ? 'completed'
            : result.summary.status === 'failed' || result.summary.status === 'expired' || result.summary.status === 'cancelled' ? 'failed' : 'partial';
          if (result.summary.status !== 'completed') {
            hadFailure ||= ['failed', 'expired'].includes(result.summary.status);
            incomplete = true;
          }
          if (result.nextCursor !== undefined) {
            if (!this.isCursor(result.nextCursor) || result.nextCursor === previousCursor) {
              categoryReceipt.blockerCode = 'cursor-did-not-advance';
              incomplete = true;
              break;
            }
            receipt.adapterCursors[adapter.category] = result.nextCursor;
            cursor = result.nextCursor;
            previousCursor = result.nextCursor;
          }
          await this.state.update(current => ({ ...current, lastRun: receipt }));
          if (result.summary.status !== 'completed' || result.nextCursor === undefined) break;
        } catch {
          incomplete = true;
          if (this.passExpired(controller.signal, deadlineAt)) {
            categoryReceipt.cleanupStatus = 'skipped';
            categoryReceipt.blockerCode = 'pass-budget-exhausted';
          } else {
            hadFailure = true;
            categoryReceipt.cleanupStatus = 'failed';
            categoryReceipt.blockerCode = 'cleanup-operation-failed';
          }
          break;
        }
      }
      if (remainingCandidates === 0 || plansExecuted >= MAX_PLANS_PER_PASS) break;
    }

    receipt.finishedAt = this.dependencies.now().toISOString();
    if (this.passExpired(controller.signal, deadlineAt)) {
      incomplete = true;
      receipt.failureCode = 'pass-budget-exhausted';
    }
    receipt.status = hadFailure && !Object.values(receipt.categories).some(item => item.status === 'measured' || item.status === 'partial')
      ? 'failed'
      : hadFailure || incomplete ? 'partial' : 'completed';
    if (trigger === 'disk-pressure' || pressureTier !== 'normal') this.pressure.markSweep(this.dependencies.now().getTime());

    try {
      await this.state.update(current => ({ ...current, lastRun: receipt }));
    } catch {
      receipt.status = 'failed';
      receipt.failureCode = 'receipt-write-failed';
    }
    return this.receiptValidator.validate(receipt)!;
  }

  overlapReceipt(trigger: StorageRetentionTrigger): StorageRetentionRunReceipt {
    return this.receipts.overlap(trigger);
  }

  private async execute(
    adapter: StorageRetentionCategoryAdapter,
    plan: StorageRetentionPlan,
    context: StorageRetentionAdapterContext,
  ): Promise<{ summary: StorageRetentionCleanupSummary; nextCursor?: string } | undefined> {
    if (plan.operation === 'storage-cleanup') {
      const summary = await this.plans.executeStorageCleanupPlan(plan, context);
      return summary ? { summary, nextCursor: plan.nextCursor } : undefined;
    }
    if (!adapter.execute) throw new Error('Owner API adapter has no executor');
    const ownerPlan = plan as StorageRetentionOwnerOperationPlan;
    const execution = await adapter.execute(structuredClone(ownerPlan), context);
    return { summary: this.plans.validateExecutionReceipt(ownerPlan, execution), nextCursor: execution.nextCursor };
  }

  private context(
    policy: StorageRetentionCategoryPolicy,
    pressureTier: StorageRetentionPressureTier,
    disk: StorageRetentionDiskSnapshot,
    deadlineAt: number,
    signal: AbortSignal,
    maxCandidates: number,
    cursor: string | null,
  ): StorageRetentionAdapterContext {
    return {
      policy: structuredClone(policy),
      pressureTier,
      disk: structuredClone(disk),
      deadlineAt,
      signal,
      maxCandidates,
      cursor,
      cleanup: { inventory: () => this.dependencies.cleanup.inventory() },
    };
  }

  private categoryPolicyAllowsCleanup(
    policy: StorageRetentionCategoryPolicy,
    usage: StorageRetentionCategoryUsage,
    disk: StorageRetentionDiskSnapshot,
    signal: AbortSignal,
    deadlineAt: number,
  ): boolean {
    return policy.automatic
      && disk.status === 'measured'
      && usage.status === 'measured'
      && usage.safelyReclaimableBytes !== null
      && usage.safelyReclaimableBytes > 0
      && !signal.aborted
      && this.dependencies.now().getTime() < deadlineAt;
  }

  private passExpired(signal: AbortSignal, deadlineAt: number): boolean {
    return signal.aborted || this.dependencies.now().getTime() >= deadlineAt;
  }

  private isCursor(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(value);
  }

  private nonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }
}
