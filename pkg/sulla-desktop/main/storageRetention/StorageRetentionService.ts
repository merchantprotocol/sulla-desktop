// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import {
  STORAGE_RETENTION_CATEGORIES,
  type StorageRetentionCategory,
  type StorageRetentionCategoryAdapter,
  type StorageRetentionCategoryPolicy,
  type StorageRetentionCategoryRunReceipt,
  type StorageRetentionCategoryUsage,
  type StorageRetentionDiskSnapshot,
  type StorageRetentionOperation,
  type StorageRetentionOperationReceipt,
  type StorageRetentionPlan,
  type StorageRetentionOwnerOperationPlan,
  type StorageRetentionStorageCleanupPlan,
  type StorageRetentionCleanupAuthority,
  type StorageRetentionPressureTier,
  type StorageRetentionRunReceipt,
  type StorageRetentionTrigger,
} from './StorageRetentionContracts';
import {
  JsonStorageRetentionStateRepository,
  StorageRetentionPolicyValidator,
  StorageRetentionReceiptValidator,
  type StorageRetentionState,
  type StorageRetentionStateRepository,
} from './StorageRetentionPolicy';

const HOUR_MS = 60 * 60 * 1000;
const PRESSURE_POLL_MS = 60 * 1000;
const PRESSURE_COOLDOWN_MS = 10 * 60 * 1000;
const PRESSURE_HYSTERESIS_BYTES = 2 * 1024 * 1024 * 1024;
const PRESSURE_RECOVERY_SAMPLES = 2;
const MAX_PASS_DURATION_MS = 50 * 60 * 1000;
const MAX_CANDIDATES_PER_PASS = 30;
const MAX_PLANS_PER_PASS = 30;
const MAX_ADAPTERS_PER_PASS = STORAGE_RETENTION_CATEGORIES.length;
const MAX_PLAN_TTL_MS = 5 * 60 * 1000;
const GiB = 1024 * 1024 * 1024;

const PRESSURE_THRESHOLDS = [
  { tier: '95' as const, usedPercent: 95, freeBytes: 3 * GiB },
  { tier: '90' as const, usedPercent: 90, freeBytes: 5 * GiB },
  { tier: '80' as const, usedPercent: 80, freeBytes: 10 * GiB },
];

type TimerHandle = ReturnType<typeof setInterval>;
type TimeoutHandle = ReturnType<typeof setTimeout>;

export interface StorageRetentionTimers {
  setInterval(callback: () => void, delayMs: number): TimerHandle;
  clearInterval(handle: TimerHandle): void;
  setTimeout(callback: () => void, delayMs: number): TimeoutHandle;
  clearTimeout(handle: TimeoutHandle): void;
}

export interface StorageRetentionServiceDependencies {
  readDiskHealth(): Promise<DataDiskHealthStatus>;
  repository: StorageRetentionStateRepository;
  cleanup: StorageRetentionCleanupAuthority;
  adapters?: readonly StorageRetentionCategoryAdapter[];
  now(): Date;
  randomId(): string;
  timers?: StorageRetentionTimers;
}

interface PressureObservation {
  tier: StorageRetentionPressureTier;
  shouldSweep: boolean;
}

/** Converts guest `/mnt/data` measurements into 80/90/95% pressure tiers with hysteresis. */
export class StorageRetentionPressureController {
  private currentTier: StorageRetentionPressureTier = 'normal';
  private lastSweepAt: number | undefined;
  private recoverySamples = 0;

  constructor(
    private readonly cooldownMs = PRESSURE_COOLDOWN_MS,
    private readonly hysteresisBytes = PRESSURE_HYSTERESIS_BYTES,
    private readonly recoverySamplesRequired = PRESSURE_RECOVERY_SAMPLES,
  ) {}

  restoreCooldown(lastRun: StorageRetentionRunReceipt | null): void {
    if (!lastRun || lastRun.pressureTier === 'normal') return;
    const timestamp = Date.parse(lastRun.finishedAt ?? lastRun.startedAt);
    if (Number.isFinite(timestamp)) this.lastSweepAt = Math.max(this.lastSweepAt ?? 0, timestamp);
  }

  observe(disk: StorageRetentionDiskSnapshot, nowMs: number): PressureObservation {
    const rawTier = this.rawTier(disk);
    if (!rawTier) return { tier: this.currentTier, shouldSweep: false };

    if (this.level(rawTier) > this.level(this.currentTier)) {
      this.currentTier = rawTier;
      this.recoverySamples = 0;
    } else if (this.level(rawTier) < this.level(this.currentTier)) {
      if (this.hasRecoveryHeadroom(disk)) this.recoverySamples += 1;
      else this.recoverySamples = 0;
      if (this.recoverySamples >= this.recoverySamplesRequired) {
        this.currentTier = rawTier;
        this.recoverySamples = 0;
      }
    } else {
      this.recoverySamples = 0;
    }

    const cooldownComplete = this.lastSweepAt === undefined || nowMs - this.lastSweepAt >= this.cooldownMs;
    return { tier: this.currentTier, shouldSweep: this.currentTier !== 'normal' && cooldownComplete };
  }

  markSweep(nowMs: number): void {
    this.lastSweepAt = nowMs;
  }

  current(): StorageRetentionPressureTier {
    return this.currentTier;
  }

  private rawTier(disk: StorageRetentionDiskSnapshot): StorageRetentionPressureTier | undefined {
    if (disk.status !== 'measured' || disk.totalBytes === null || disk.totalBytes <= 0
      || disk.freeBytes === null || disk.freeBytes < 0 || disk.freeBytes > disk.totalBytes
      || disk.usedPercent === null || !Number.isFinite(disk.usedPercent)) return undefined;

    return PRESSURE_THRESHOLDS.find(threshold => disk.usedPercent! >= threshold.usedPercent || disk.freeBytes! < threshold.freeBytes)?.tier ?? 'normal';
  }

  private hasRecoveryHeadroom(disk: StorageRetentionDiskSnapshot): boolean {
    if (disk.status !== 'measured' || disk.freeBytes === null || disk.usedPercent === null) return false;
    const threshold = PRESSURE_THRESHOLDS.find(item => item.tier === this.currentTier);
    if (!threshold) return true;
    return disk.freeBytes >= threshold.freeBytes + this.hysteresisBytes && disk.usedPercent < threshold.usedPercent;
  }

  private level(tier: StorageRetentionPressureTier): number {
    return tier === '95' ? 3 : tier === '90' ? 2 : tier === '80' ? 1 : 0;
  }
}

/** One bounded coordinator; adapters are registered before start and own only their domain APIs. */
export class StorageRetentionService {
  private static activeService: StorageRetentionService | undefined;
  private static readonly pendingAdapters = new Map<StorageRetentionCategory, StorageRetentionCategoryAdapter>();

  private readonly adapters = new Map<StorageRetentionCategory, StorageRetentionCategoryAdapter>();
  private readonly policyValidator = new StorageRetentionPolicyValidator();
  private readonly receiptValidator = new StorageRetentionReceiptValidator();
  private readonly pressure = new StorageRetentionPressureController();
  private readonly timers: StorageRetentionTimers;
  private started = false;
  private hourlyTimer: TimerHandle | undefined;
  private pressureTimer: TimerHandle | undefined;
  private inFlight: Promise<StorageRetentionRunReceipt> | undefined;
  private activeAbortController: AbortController | undefined;
  private stateWriteSerial: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: StorageRetentionServiceDependencies) {
    this.timers = dependencies.timers ?? {
      setInterval: (callback, delayMs) => setInterval(callback, delayMs),
      clearInterval: handle => clearInterval(handle),
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: handle => clearTimeout(handle),
    };
    for (const adapter of dependencies.adapters ?? []) this.registerAdapter(adapter);
  }

  /** Register from an owning subsystem without editing the orchestration or lifecycle modules. */
  static registerAdapter(adapter: StorageRetentionCategoryAdapter): void {
    if (this.activeService) {
      this.activeService.registerAdapter(adapter);
      return;
    }
    if (this.pendingAdapters.has(adapter.category)) throw new Error('Only one composed adapter is allowed per storage category');
    this.pendingAdapters.set(adapter.category, adapter);
  }

  /** Called by the application lifecycle before start(); flushes any owner modules loaded earlier. */
  static activate(service: StorageRetentionService): void {
    if (this.activeService && this.activeService !== service) throw new Error('A storage-retention service is already active');
    this.activeService = service;
    for (const adapter of this.pendingAdapters.values()) service.registerAdapter(adapter);
    this.pendingAdapters.clear();
  }

  static deactivate(service: StorageRetentionService): void {
    if (this.activeService === service) this.activeService = undefined;
  }

  /** An active pass uses a snapshot; adapters registered during it become eligible next pass. */
  registerAdapter(adapter: StorageRetentionCategoryAdapter): void {
    if (!this.isValidAdapter(adapter)) throw new Error('Invalid storage-retention adapter');
    if (this.adapters.has(adapter.category)) throw new Error('Only one composed adapter is allowed per storage category');
    this.adapters.set(adapter.category, adapter);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.hourlyTimer = this.timers.setInterval(() => { void this.run('hourly'); }, HOUR_MS);
    this.pressureTimer = this.timers.setInterval(() => { void this.checkDiskPressure(); }, PRESSURE_POLL_MS);
    this.unref(this.hourlyTimer);
    this.unref(this.pressureTimer);
    void this.run('startup');
  }

  stop(): void {
    this.started = false;
    if (this.hourlyTimer) this.timers.clearInterval(this.hourlyTimer);
    if (this.pressureTimer) this.timers.clearInterval(this.pressureTimer);
    this.hourlyTimer = undefined;
    this.pressureTimer = undefined;
    this.activeAbortController?.abort();
  }

  /** Explicit one-pass entry point used by startup, the hourly timer, pressure, and focused tests. */
  run(trigger: StorageRetentionTrigger = 'manual'): Promise<StorageRetentionRunReceipt> {
    return this.beginRun(trigger);
  }

  /** Re-sample after a backend health event; unknown measurements never authorize cleanup. */
  async checkDiskPressure(): Promise<StorageRetentionRunReceipt | undefined> {
    if (!this.started) return undefined;
    const disk = await this.readDiskSnapshot();
    if (!this.started) return undefined;
    const nowMs = this.dependencies.now().getTime();
    const observation = this.pressure.observe(disk, nowMs);
    if (!observation.shouldSweep) return undefined;
    return this.beginRun('disk-pressure', disk, observation.tier);
  }

  async getState(): Promise<StorageRetentionState> {
    const state = await this.dependencies.repository.read();
    return {
      version: 1,
      policy: this.policyValidator.validate(state.policy),
      lastRun: this.receiptValidator.validate(state.lastRun),
    };
  }

  async updatePolicy(input: unknown): Promise<StorageRetentionState['policy']> {
    const policy = this.policyValidator.validate(input);
    await this.updateState(state => ({ ...state, policy }));
    return structuredClone(policy);
  }

  private beginRun(
    trigger: StorageRetentionTrigger,
    suppliedDisk?: StorageRetentionDiskSnapshot,
    suppliedTier?: StorageRetentionPressureTier,
  ): Promise<StorageRetentionRunReceipt> {
    if (this.inFlight) return Promise.resolve(this.overlapReceipt(trigger));

    const started = this.dependencies.now();
    const controller = new AbortController();
    const deadlineAt = started.getTime() + MAX_PASS_DURATION_MS;
    this.activeAbortController = controller;
    const deadlineTimer = this.timers.setTimeout(() => controller.abort(), MAX_PASS_DURATION_MS);
    const run = this.performRun(trigger, suppliedDisk, suppliedTier, started, controller, deadlineAt);
    this.inFlight = run;
    return run.finally(() => {
      this.timers.clearTimeout(deadlineTimer);
      if (this.inFlight === run) this.inFlight = undefined;
      if (this.activeAbortController === controller) this.activeAbortController = undefined;
    });
  }

  private async performRun(
    trigger: StorageRetentionTrigger,
    suppliedDisk?: StorageRetentionDiskSnapshot,
    suppliedTier?: StorageRetentionPressureTier,
    started = this.dependencies.now(),
    controller = new AbortController(),
    deadlineAt = started.getTime() + MAX_PASS_DURATION_MS,
  ): Promise<StorageRetentionRunReceipt> {
    const startedAt = started.toISOString();
    const disk = suppliedDisk ?? await this.readDiskSnapshot();
    let state:StorageRetentionState;
    try {
      state = await this.dependencies.repository.read();
      state.policy = this.policyValidator.validate(state.policy);
      state.lastRun = this.receiptValidator.validate(state.lastRun);
    } catch {
      return this.failedReceipt(trigger, startedAt, disk, 'state-unavailable');
    }

    this.pressure.restoreCooldown(state.lastRun);
    const observation = this.pressure.observe(disk, started.getTime());
    const pressureTier = suppliedTier ?? observation.tier;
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
        await this.updateState(current => ({ ...current, lastRun: interrupted }));
      }
      await this.updateState(current => ({ ...current, lastRun: receipt }));
    } catch {
      return this.failedReceipt(trigger, startedAt, disk, 'state-write-failed', pressureTier);
    }

    const orderedAdapters = this.orderedAdapters(pressureTier, receipt.fairnessCursor);
    let hadFailure = false;
    let incomplete = false;

    const selectedAdapters = orderedAdapters.slice(0, MAX_ADAPTERS_PER_PASS);
      for (let index = 0; index < selectedAdapters.length; index += 1) {
        const adapter = selectedAdapters[index];
        receipt.fairnessCursor = adapter.category;
        if (controller.signal.aborted || this.dependencies.now().getTime() >= deadlineAt) {
          incomplete = true;
          for (const skipped of selectedAdapters.slice(index)) {
            receipt.categories[skipped.category] = { status: 'skipped', blockerCode: 'pass-budget-exhausted', cleanupStatus: 'skipped' };
          }
          break;
        }

        const categoryPolicy = state.policy.categories[adapter.category];
        const context = this.context(categoryPolicy, pressureTier, disk, deadlineAt, controller.signal,
          MAX_CANDIDATES_PER_PASS, receipt.adapterCursors[adapter.category] ?? null);
        try {
          const usage = this.validateUsage(await adapter.inspect(context));
          if (this.passExpired(controller.signal, deadlineAt)) {
            receipt.categories[adapter.category] = { status: 'skipped', blockerCode: 'pass-budget-exhausted', cleanupStatus: 'skipped' };
            incomplete = true;
            continue;
          }
          receipt.categories[adapter.category] = { status: usage.status, usage, cleanupStatus: 'not-requested' };
          if (usage.status !== 'measured') incomplete = true;
        } catch {
          if (this.passExpired(controller.signal, deadlineAt)) {
            incomplete = true;
            receipt.categories[adapter.category] = { status: 'skipped', blockerCode: 'pass-budget-exhausted', cleanupStatus: 'skipped' };
          } else {
            hadFailure = true;
            receipt.categories[adapter.category] = { status: 'failed', blockerCode: 'category-inspection-failed', cleanupStatus: 'skipped' };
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
        if (!this.categoryPolicyAllowsCleanup(state.policy.categories[adapter.category], categoryReceipt.usage, disk, controller.signal, deadlineAt, this.dependencies.now().getTime())) {
          categoryReceipt.cleanupStatus = state.policy.categories[adapter.category].automatic ? 'skipped' : 'not-requested';
          if (state.policy.categories[adapter.category].automatic && disk.status === 'unknown') categoryReceipt.blockerCode = 'disk-usage-unknown';
          if (state.policy.categories[adapter.category].automatic && categoryReceipt.usage.safelyReclaimableBytes === null) categoryReceipt.blockerCode = 'reclaimable-usage-unknown';
          continue;
        }
        let cursor = receipt.adapterCursors[adapter.category] ?? null;
        let previousCursor = cursor;
        while (remainingCandidates > 0 && plansExecuted < MAX_PLANS_PER_PASS) {
          if (controller.signal.aborted || this.dependencies.now().getTime() >= deadlineAt) {
            categoryReceipt.cleanupStatus = 'skipped';
            categoryReceipt.blockerCode = 'pass-budget-exhausted';
            incomplete = true;
            break;
          }
          const context = this.context(state.policy.categories[adapter.category], pressureTier, disk, deadlineAt,
            controller.signal, remainingCandidates, cursor);
          try {
            const plan = await adapter.plan(context, categoryReceipt.usage);
            if (this.passExpired(controller.signal, deadlineAt)) {
              categoryReceipt.cleanupStatus = 'skipped';
              categoryReceipt.blockerCode = 'pass-budget-exhausted';
              incomplete = true;
              break;
            }
            if (!plan) break;
            if (!this.isValidPlan(plan, adapter, started.getTime(), deadlineAt, remainingCandidates)) {
              categoryReceipt.cleanupStatus = 'skipped';
              categoryReceipt.blockerCode = 'invalid-or-over-budget-plan';
              incomplete = true;
              break;
            }
            if (controller.signal.aborted || this.dependencies.now().getTime() >= deadlineAt) {
              categoryReceipt.cleanupStatus = 'skipped';
              categoryReceipt.blockerCode = 'pass-budget-exhausted';
              incomplete = true;
              break;
            }

            let summary:StorageRetentionCleanupSummary;
            let nextCursor:string | undefined;
            if (plan.operation === 'storage-cleanup') {
              const result = await this.executeStorageCleanupPlan(plan, context);
              if (!result) {
                categoryReceipt.cleanupStatus = 'skipped';
                categoryReceipt.blockerCode = 'pass-budget-exhausted';
                incomplete = true;
                break;
              }
              summary = result;
              nextCursor = plan.nextCursor;
            } else {
              if (!adapter.execute) throw new Error('Owner API adapter has no executor');
              const ownerPlan = plan as StorageRetentionOwnerOperationPlan;
              const result = await adapter.execute(structuredClone(ownerPlan), context);
              summary = this.validateExecutionReceipt(ownerPlan, result);
              nextCursor = result.nextCursor;
            }
            if (this.passExpired(controller.signal, deadlineAt)) {
              categoryReceipt.blockerCode = 'pass-budget-exhausted';
              incomplete = true;
            }
            receipt.cleanupSummary.push(summary);
            remainingCandidates -= summary.targetCount;
            plansExecuted += 1;
            categoryReceipt.cleanupStatus = summary.status === 'completed' ? 'completed'
              : summary.status === 'failed' || summary.status === 'expired' || summary.status === 'cancelled' ? 'failed' : 'partial';
            if (summary.status !== 'completed') {
              hadFailure ||= ['failed', 'expired'].includes(summary.status);
              incomplete = true;
            }
            if (nextCursor !== undefined) {
              if (!this.isCursor(nextCursor) || nextCursor === previousCursor) {
                categoryReceipt.blockerCode = 'cursor-did-not-advance';
                incomplete = true;
                break;
              }
              receipt.adapterCursors[adapter.category] = nextCursor;
              cursor = nextCursor;
              previousCursor = nextCursor;
            }
            await this.updateState(current => ({ ...current, lastRun: receipt }));
            if (summary.status !== 'completed' || nextCursor === undefined) break;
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
      await this.updateState(current => ({ ...current, lastRun: receipt }));
    } catch {
      receipt.status = 'failed';
      receipt.failureCode = 'receipt-write-failed';
    }
    return this.receiptValidator.validate(receipt)!;
  }

  private context(
    policy: StorageRetentionCategoryPolicy,
    pressureTier: StorageRetentionPressureTier,
    disk: StorageRetentionDiskSnapshot,
    deadlineAt: number,
    signal: AbortSignal,
    maxCandidates: number,
    cursor: string | null,
  ) {
    return {
      policy: structuredClone(policy),
      pressureTier,
      disk: structuredClone(disk),
      deadlineAt,
      signal,
      maxCandidates,
      cursor,
      cleanup: { inventory: () => this.dependencies.cleanup.inventory() },
    } as const;
  }

  private orderedAdapters(pressureTier: StorageRetentionPressureTier, fairnessCursor: StorageRetentionCategory | null):StorageRetentionCategoryAdapter[] {
    const categoryPriority:StorageRetentionCategory[] = pressureTier === '95'
      ? ['conversation-logs', 'application-logs', 'scratch', 'package-cache', 'provider-cli', 'docker-images', 'buildkit-cache', 'agent-workspaces', 'conversation-runtime', 'docker-logs', 'postgres']
      : pressureTier === '90'
        ? ['conversation-logs', 'application-logs', 'scratch', 'docker-images', 'buildkit-cache', 'package-cache', 'provider-cli', 'agent-workspaces', 'conversation-runtime', 'docker-logs', 'postgres']
        : ['conversation-logs', 'application-logs', 'scratch', 'package-cache', 'provider-cli', 'agent-workspaces', 'docker-images', 'buildkit-cache', 'conversation-runtime', 'docker-logs', 'postgres'];
    const adapters = categoryPriority.flatMap(category => {
      const adapter = this.adapters.get(category);
      return adapter ? [adapter] : [];
    });
    const lastIndex = adapters.findIndex(adapter => adapter.category === fairnessCursor);
    return lastIndex < 0 ? adapters : [...adapters.slice(lastIndex + 1), ...adapters.slice(0, lastIndex + 1)];
  }

  private validateUsage(usage: StorageRetentionCategoryUsage): StorageRetentionCategoryUsage {
    if (!usage || !['measured', 'partial', 'unknown'].includes(usage.status)
      || !(usage.usedBytes === null || this.nonNegativeSafeInteger(usage.usedBytes))
      || !(usage.safelyReclaimableBytes === null || this.nonNegativeSafeInteger(usage.safelyReclaimableBytes))
      || !(usage.protectedBytes === null || this.nonNegativeSafeInteger(usage.protectedBytes))
      || !Number.isFinite(Date.parse(usage.observedAt)) || new Date(usage.observedAt).toISOString() !== usage.observedAt
      || !Array.isArray(usage.blockers) || !usage.blockers.every(code => this.isReasonCode(code))) {
      throw new Error('Invalid category usage');
    }
    if (usage.usedBytes !== null
      && ((usage.safelyReclaimableBytes !== null && usage.safelyReclaimableBytes > usage.usedBytes)
        || (usage.protectedBytes !== null && usage.protectedBytes > usage.usedBytes))) {
      throw new Error('Category usage exceeds measured bytes');
    }
    return structuredClone(usage);
  }

  private isValidPlan(
    plan: StorageRetentionPlan,
    adapter: StorageRetentionCategoryAdapter,
    startedAt: number,
    deadlineAt: number,
    remainingCandidates: number,
  ): boolean {
    const createdAt = Date.parse(plan?.createdAt ?? '');
    const expiresAt = Date.parse(plan?.expiresAt ?? '');
    const common = Boolean(plan)
      && plan.adapterId === adapter.adapterId
      && plan.category === adapter.category
      && plan.operation === adapter.operation
      && Number.isFinite(createdAt) && createdAt >= startedAt && createdAt <= deadlineAt
      && Number.isFinite(expiresAt) && expiresAt > this.dependencies.now().getTime() && expiresAt > createdAt && expiresAt - createdAt <= MAX_PLAN_TTL_MS
      && this.nonNegativeSafeInteger(plan.estimatedReclaimableBytes);
    if (!common) return false;
    if (plan.operation === 'storage-cleanup') {
      return (plan.category === 'agent-workspaces' || plan.category === 'conversation-runtime')
        && Array.isArray(plan.targetIds)
        && plan.targetIds.length > 0 && plan.targetIds.length <= Math.min(remainingCandidates, MAX_CANDIDATES_PER_PASS)
        && new Set(plan.targetIds).size === plan.targetIds.length
        && plan.targetIds.every(targetId => this.isSafeIdentifier(targetId))
        && (plan.nextCursor === undefined || this.isCursor(plan.nextCursor));
    }
    return typeof plan.planId === 'string' && this.isSafeIdentifier(plan.planId)
      && Number.isSafeInteger(plan.candidateCount) && plan.candidateCount > 0 && plan.candidateCount <= remainingCandidates;
  }

  private validateExecutionReceipt(
    plan: StorageRetentionOwnerOperationPlan,
    result: StorageRetentionOperationReceipt,
  ) {
    if (!result || !['completed', 'partial', 'failed', 'blocked', 'expired', 'cancelled'].includes(result.status)
      || !Number.isFinite(Date.parse(result.completedAt))
      || !this.nonNegativeSafeInteger(result.removedBytes)
      || !(result.guestFreeSpaceDeltaBytes === null || Number.isSafeInteger(result.guestFreeSpaceDeltaBytes))
      || !Number.isSafeInteger(result.skippedCount) || result.skippedCount < 0
      || !Array.isArray(result.blockerCodes) || !result.blockerCodes.every(code => this.isReasonCode(code))
      || (result.nextCursor !== undefined && !this.isCursor(result.nextCursor))) {
      throw new Error('Invalid category execution receipt');
    }
    return {
      category: plan.category,
      adapterId: plan.adapterId,
      operation: plan.operation,
      planId: plan.planId,
      status: result.status as StorageRetentionOperationStatus,
      targetCount: plan.candidateCount,
      estimatedReclaimableBytes: plan.estimatedReclaimableBytes,
      removedBytes: result.removedBytes,
      guestFreeSpaceDeltaBytes: result.guestFreeSpaceDeltaBytes,
      skippedCount: result.skippedCount,
      blockerCodes: [...new Set(result.blockerCodes)],
    };
  }

  private async executeStorageCleanupPlan(
    plan: StorageRetentionStorageCleanupPlan,
    context: Pick<StorageRetentionAdapterContext, 'signal' | 'deadlineAt'>,
  ): Promise<StorageRetentionCleanupSummary | undefined> {
    if (this.passExpired(context.signal, context.deadlineAt)) return undefined;
    const safePlan = await this.dependencies.cleanup.plan({ targetIds: [...plan.targetIds] });
    // StorageCleanup planning does I/O too; an over-budget revalidation must never reach delete.
    if (this.passExpired(context.signal, context.deadlineAt)) return undefined;
    if (safePlan.targets.length !== plan.targetIds.length || safePlan.blocked.length > 0) {
      throw new Error('StorageCleanup no longer validates every requested target');
    }
    const receipt = await this.dependencies.cleanup.execute(safePlan.id);
    if (receipt.planId !== safePlan.id) throw new Error('StorageCleanup returned a mismatched receipt');
    const status:StorageRetentionOperationStatus = receipt.status === 'completed' ? 'completed'
      : receipt.status === 'partial' ? 'partial'
        : receipt.status === 'expired' ? 'expired'
          : receipt.status === 'cancelled' ? 'cancelled'
            : receipt.status === 'failed' ? 'failed' : 'partial';
    const blockerCodes = Array.from(new Set(receipt.targets.flatMap(target => {
      if (target.status === 'removed') return [];
      if (target.status === 'blocked') return ['target-revalidated-as-blocked'];
      if (target.status === 'failed') return ['target-operation-failed'];
      if (target.status === 'partial') return ['target-operation-partial'];
      return ['target-operation-incomplete'];
    })));
    return {
      category: plan.category,
      adapterId: plan.adapterId,
      operation: plan.operation,
      planId: safePlan.id,
      status,
      targetCount: safePlan.targets.length,
      estimatedReclaimableBytes: safePlan.estimatedRecoverableBytes,
      removedBytes: this.nonNegativeSafeInteger(receipt.removedBytes) ? receipt.removedBytes : 0,
      guestFreeSpaceDeltaBytes: Number.isSafeInteger(receipt.guestFreeSpaceDeltaBytes) ? receipt.guestFreeSpaceDeltaBytes : null,
      skippedCount: receipt.targets.filter(target => target.status !== 'removed').length,
      blockerCodes,
    };
  }

  private isValidAdapter(adapter: StorageRetentionCategoryAdapter): boolean {
    if (!adapter || !(STORAGE_RETENTION_CATEGORIES as readonly string[]).includes(adapter.category)
      || typeof adapter.adapterId !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,63}$/i.test(adapter.adapterId)) return false;
    const allowedOperations:Partial<Record<StorageRetentionCategory, StorageRetentionOperation[]>> = {
      'conversation-runtime': ['conversation-runtime-owner-api', 'storage-cleanup'],
      'conversation-logs': ['diagnostic-log-writer'],
      'application-logs': ['diagnostic-log-writer'],
      'agent-workspaces': ['storage-cleanup'],
      scratch: ['scratch-owner-api'],
      'package-cache': ['package-manager-cache-gc'],
      'provider-cli': ['provider-cli-version-prune'],
      'docker-images': ['docker-verified-image-tags'],
      'buildkit-cache': ['buildkit-builder-cache'],
    };
    const supported = Boolean(allowedOperations[adapter.category]?.includes(adapter.operation));
    return supported
      && typeof adapter.inspect === 'function'
      && typeof adapter.plan === 'function'
      && (adapter.operation === 'storage-cleanup' ? adapter.execute === undefined : typeof adapter.execute === 'function');
  }

  private async readDiskSnapshot(): Promise<StorageRetentionDiskSnapshot> {
    try {
      const status = await this.dependencies.readDiskHealth();
      if ((status.state !== 'ok' && status.state !== 'warning')
        || !this.nonNegativeSafeInteger(status.totalBytes) || status.totalBytes === 0
        || !this.nonNegativeSafeInteger(status.freeBytes) || status.freeBytes > status.totalBytes) return this.unknownDisk();
      return {
        status: 'measured',
        totalBytes: status.totalBytes,
        freeBytes: status.freeBytes,
        usedPercent: (status.totalBytes - status.freeBytes) / status.totalBytes * 100,
      };
    } catch {
      return this.unknownDisk();
    }
  }

  private unknownDisk():StorageRetentionDiskSnapshot {
    return { status: 'unknown', totalBytes: null, freeBytes: null, usedPercent: null };
  }

  private async updateState(update: (state: StorageRetentionState) => StorageRetentionState): Promise<StorageRetentionState> {
    const operation = this.stateWriteSerial.then(async() => {
      const current = await this.dependencies.repository.read();
      const next = update(structuredClone(current));
      await this.dependencies.repository.write(next);
      return structuredClone(next);
    });
    this.stateWriteSerial = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private failedReceipt(
    trigger: StorageRetentionTrigger,
    startedAt: string,
    disk: StorageRetentionDiskSnapshot,
    failureCode: string,
    pressureTier: StorageRetentionPressureTier = this.pressure.current(),
  ): StorageRetentionRunReceipt {
    return {
      runId: this.dependencies.randomId(),
      trigger,
      startedAt,
      finishedAt: this.dependencies.now().toISOString(),
      status: 'failed',
      pressureTier,
      disk,
      categories: {},
      fairnessCursor: null,
      adapterCursors: {},
      cleanupSummary: [],
      failureCode,
    };
  }

  private overlapReceipt(trigger: StorageRetentionTrigger): StorageRetentionRunReceipt {
    const now = this.dependencies.now().toISOString();
    return {
      runId: this.dependencies.randomId(),
      trigger,
      startedAt: now,
      finishedAt: now,
      status: 'skipped-overlap',
      pressureTier: this.pressure.current(),
      disk: this.unknownDisk(),
      categories: {},
      fairnessCursor: null,
      adapterCursors: {},
      cleanupSummary: [],
    };
  }

  private nonNegativeSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  private isReasonCode(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value);
  }

  private isSafeIdentifier(value: unknown): value is string {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]{0,127}$/i.test(value);
  }

  private isCursor(value: unknown): value is string {
    return this.isSafeIdentifier(value);
  }

  private passExpired(signal: AbortSignal, deadlineAt: number): boolean {
    return signal.aborted || this.dependencies.now().getTime() >= deadlineAt;
  }

  private categoryPolicyAllowsCleanup(
    policy: StorageRetentionCategoryPolicy,
    usage: StorageRetentionCategoryUsage,
    disk: StorageRetentionDiskSnapshot,
    signal: AbortSignal,
    deadlineAt: number,
    nowMs: number,
  ): boolean {
    return policy.automatic
      && disk.status === 'measured'
      && usage.status === 'measured'
      && usage.safelyReclaimableBytes !== null
      && usage.safelyReclaimableBytes > 0
      && !signal.aborted
      && nowMs < deadlineAt;
  }

  private unref(timer: TimerHandle): void {
    (timer as TimerHandle & { unref?: () => void }).unref?.();
  }
}
