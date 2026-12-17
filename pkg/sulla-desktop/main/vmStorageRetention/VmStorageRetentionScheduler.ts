// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type { VmStorageRetentionPassRequest } from './VmStorageRetentionRunner';
import {
  VmStorageMaintenanceDisabledError,
  type VmStorageMutationGuard,
  type VmStorageRetentionLogger,
  type VmStorageRetentionPassResult,
} from './VmStorageRetentionTypes';
import {
  VmStoragePressurePolicy,
  type VmStoragePressureAssessment,
  type VmStoragePressureDiskReading,
  type VmStoragePressureSource,
  type VmStoragePressureTier,
} from './VmStoragePressurePolicy';

export const VM_STORAGE_RETENTION_STARTUP_DELAY_MS = 2 * 60 * 1_000;
export const VM_STORAGE_RETENTION_TICK_MS = 60 * 60 * 1_000;
/** Heavy tasks (image/build-cache prune, git repack, fstrim, ...) wait this long after start. */
export const VM_STORAGE_RETENTION_HEAVY_TASK_GRACE_MS = 30 * 60 * 1_000;
/** stop() waits at most this long for an in-flight pass, so it can never hold up app shutdown. */
export const VM_STORAGE_RETENTION_STOP_WAIT_MS = 5_000;
export const VM_STORAGE_RETENTION_RETRY_BASE_MS = 5_000;
export const VM_STORAGE_RETENTION_RETRY_MAX_MS = 5 * 60 * 1_000;

export interface VmStorageRetentionPassRunner {
  runPass(settings: VmStorageMaintenanceSettings, request: VmStorageRetentionPassRequest): Promise<VmStorageRetentionPassResult>;
}

export interface VmStorageSettingsSource {
  read(): Promise<VmStorageMaintenanceSettings>;
  onChange(listener: (settings: VmStorageMaintenanceSettings) => void): () => void;
}

export interface VmStorageRetentionTimers {
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  /** Retained for callers injecting the older timer interface; the scheduler uses one timeout only. */
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

interface VmStorageRetentionPassLease {
  generation: number;
  controller: AbortController;
  signal: AbortSignal;
}

/**
 * Owns a single queued timer. It samples optional pressure on its configured
 * cadence, runs normal work hourly and shortens the same timer's deadline for
 * sustained pressure tiers. Disabling maintenance clears that timer and aborts
 * the active pass; the runner's guard re-reads the master switch before every task.
 */
export class VmStorageRetentionScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private timerToken = 0;
  private inFlight?: Promise<VmStorageRetentionPassResult | undefined>;
  private unsubscribe?: () => void;
  private subscriptionId = 0;
  private started = false;
  private generation = 0;
  private startedAtMs = 0;
  private initialPassAtMs = 0;
  private initialPassPending = false;
  private lastPassAtMs?: number;
  /** The last completed pass ran light tasks only (startup grace); heavy work is still owed. */
  private heavyWorkDeferred = false;
  private latestSettings?: VmStorageMaintenanceSettings;
  private settingsRetryCount = 0;
  private settingsRetryNotBeforeMs?: number;
  private passRetryCount = 0;
  private passRetryNotBeforeMs?: number;
  private cancellation = new AbortController();

  constructor(
    private readonly runner: VmStorageRetentionPassRunner,
    private readonly settings: VmStorageSettingsSource,
    private readonly logger: VmStorageRetentionLogger,
    private readonly startupDelayMs = VM_STORAGE_RETENTION_STARTUP_DELAY_MS,
    /** Explicit override (tests); when undefined `storage.maintenance.intervalMinutes` decides. */
    private readonly tickMs: number | undefined = undefined,
    private readonly timers: VmStorageRetentionTimers = {
      setTimeout:    (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout:  timer => clearTimeout(timer),
      setInterval:   (callback, milliseconds) => setInterval(callback, milliseconds),
      clearInterval: timer => clearInterval(timer),
    },
    /** Explicit override (tests); when undefined `storage.maintenance.heavyTaskGraceMinutes` decides. */
    private readonly heavyTaskGraceMs: number | undefined = undefined,
    private readonly stopWaitMs = VM_STORAGE_RETENTION_STOP_WAIT_MS,
    private readonly now: () => number = Date.now,
    private readonly pressureSource?: VmStoragePressureSource,
    private readonly pressurePolicy = new VmStoragePressurePolicy(),
  ) {}

  /**
   * Latest pressure assessment from this scheduler's own sampling. Read-only:
   * the agent-container pruner uses it to enter #3775's low-disk mode (S7),
   * so pressure has one sampler and one timer.
   */
  pressureSnapshot(): VmStoragePressureAssessment {
    return this.pressurePolicy.snapshot();
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.generation += 1;
    this.cancellation = new AbortController();
    this.startedAtMs = this.now();
    this.initialPassAtMs = this.startedAtMs + this.startupDelayMs;
    this.initialPassPending = true;
    this.lastPassAtMs = undefined;
    this.heavyWorkDeferred = false;
    this.latestSettings = undefined;
    this.clearSettingsRetry();
    this.clearPassRetry();
    this.pressurePolicy.reset();

    const subscriptionId = ++this.subscriptionId;
    this.unsubscribe = this.settings.onChange(settings => {
      if (this.started && this.subscriptionId === subscriptionId) this.reschedule(settings);
    });
    const lease = this.captureLease();
    try {
      const settings = await this.settings.read();
      if (!this.isCurrent(lease) || !this.started) return;
      const acceptedLease = this.acceptReadSettings(settings, lease);
      if (acceptedLease) this.rearmTimer();
    } catch (error) {
      if (!this.isCurrent(lease) || !this.started) return;
      this.recordSettingsFailure();
      this.logFailure('settings read', error);
      this.rearmTimer();
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    this.subscriptionId += 1;
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearTimer();
    this.cancellation.abort();
    this.initialPassPending = false;
    this.lastPassAtMs = undefined;
    this.heavyWorkDeferred = false;
    this.latestSettings = undefined;
    this.clearSettingsRetry();
    this.clearPassRetry();
    this.pressurePolicy.reset();
    await this.settleWithin(this.inFlight, this.stopWaitMs);
  }

  /** Arms, re-arms, or disarms the single queue timer for the latest settings. */
  reschedule(settings: VmStorageMaintenanceSettings): void {
    const previousSettings = this.latestSettings;
    const changed = !this.sameSettings(previousSettings, settings);

    if (this.started && changed) {
      this.advanceGeneration(settings.enabled);
      this.clearTimer();
    }
    this.latestSettings = settings;
    this.clearSettingsRetry();

    if (!this.started) return;

    if (!settings.enabled) {
      if (changed && (this.timer !== undefined || this.inFlight)) {
        this.logger.info('[vm-storage-retention] Scheduled maintenance disabled in settings.');
      }
      this.clearTimer();
      this.cancellation.abort();
      this.pressurePolicy.reset();
      this.initialPassPending = true;
      this.lastPassAtMs = undefined;
      this.heavyWorkDeferred = false;
      this.clearPassRetry();
      return;
    }

    if (previousSettings && !previousSettings.enabled) {
      this.initialPassPending = true;
      this.initialPassAtMs = this.now() + this.startupDelayMs;
      this.lastPassAtMs = undefined;
      this.heavyWorkDeferred = false;
      this.pressurePolicy.reset();
      this.clearPassRetry();
    } else if (!previousSettings || !this.samePressureSettings(previousSettings, settings)) {
      this.pressurePolicy.reset();
    }

    if (changed) this.clearTimer();
    if (this.timer === undefined) this.armNextTimer(settings);
  }

  async runScheduled(): Promise<VmStorageRetentionPassResult | undefined> {
    const requestedLease = this.captureLease();
    const existing = this.inFlight;
    if (existing) {
      try {
        return await existing;
      } catch {
        return undefined;
      } finally {
        this.rearmTimer();
      }
    }
    if (this.settingsRetryNotBeforeMs !== undefined && this.now() < this.settingsRetryNotBeforeMs) {
      this.rearmTimer();
      return undefined;
    }

    let lease = requestedLease;
    const operation = this.track(async() => {
      let settings: VmStorageMaintenanceSettings;
      try {
        settings = await this.settings.read();
      } catch (error) {
        if (this.isCurrent(lease)) {
          this.recordSettingsFailure();
          this.logFailure('settings read', error);
        }
        return undefined;
      }
      if (!this.isCurrent(lease)) return undefined;
      this.clearSettingsRetry();
      const firstAcceptedLease = this.acceptReadSettings(settings, lease);
      if (!firstAcceptedLease) return undefined;
      lease = firstAcceptedLease;
      settings = this.latestSettings ?? settings;

      if (!settings.enabled) {
        this.reschedule(settings);
        return undefined;
      }
      if (lease.signal.aborted) return undefined;

      if (this.pressureSource && this.pressurePolicy.isSampleDue(settings, this.now())) {
        const sampledAtMs = this.now();
        let reading: VmStoragePressureDiskReading;
        try {
          reading = await this.pressureSource.read();
        } catch {
          reading = { status: 'unknown', totalBytes: null, freeBytes: null, observedAtMs: sampledAtMs };
        }
        if (!this.isCurrent(lease) || lease.signal.aborted) return undefined;
        this.pressurePolicy.observe(reading, settings, this.now());
      }

      try {
        settings = await this.settings.read();
      } catch (error) {
        if (this.isCurrent(lease)) {
          this.recordSettingsFailure();
          this.logFailure('settings read', error);
        }
        return undefined;
      }
      if (!this.isCurrent(lease)) return undefined;
      this.clearSettingsRetry();
      const latestLease = this.acceptReadSettings(settings, lease);
      if (!latestLease) return undefined;
      lease = latestLease;
      settings = this.latestSettings ?? settings;

      if (!settings.enabled) {
        this.reschedule(settings);
        return undefined;
      }
      if (lease.signal.aborted) return undefined;

      const nowMs = this.now();
      const pressure = this.pressurePolicy.snapshot();
      if (nowMs < this.nextPassDeadline(settings, nowMs)) return undefined;

      // The startup grace protects a healthy disk from boot-time churn. On a low
      // disk the heavy steps are the only ones that free real space, so run them now.
      const lightOnly = !this.pressurePolicy.isLowDisk() && nowMs - this.startedAtMs < this.heavyGraceMs(settings);
      try {
        const result = await this.runner.runPass(settings, {
          trigger: 'scheduled',
          dryRun: false,
          lightOnly,
          signal: lease.signal,
          mutationGuard: this.createMutationGuard(false, lease),
          pressure,
          isCurrent: () => this.isCurrent(lease),
        });
        if (!this.isCurrent(lease) || lease.signal.aborted) return undefined;
        this.lastPassAtMs = this.now();
        this.initialPassPending = false;
        this.heavyWorkDeferred = lightOnly;
        this.clearPassRetry();
        return result;
      } catch (error) {
        if (this.isCurrent(lease) && !lease.signal.aborted) this.recordPassFailure();
        this.logFailure('scheduled pass', error);
        return undefined;
      }
    });

    try {
      return await operation;
    } catch (error) {
      if (this.isCurrent(lease) && !lease.signal.aborted) this.recordPassFailure();
      this.logFailure('scheduled pass', error);
      return undefined;
    } finally {
      // Re-arm from current state even when this pass went stale: timers are never
      // armed while a pass is in flight, so the pass that ends must hand the slot on.
      this.rearmTimer();
    }
  }

  /**
   * Runs enabled tasks now, or accepts an off-state dry run for read-only reporting.
   * With maintenance off, task schedules still see the disabled settings and may
   * skip work; dry runs never persist runner state or advance scheduler deadlines.
   */
  async runNow(options: { dryRun: boolean }): Promise<VmStorageRetentionPassResult> {
    while (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // A failed pass releases admission; a manual request may then claim it.
      }
    }

    let lease = this.captureLease();
    const operation = this.track(async() => {
      let settings: VmStorageMaintenanceSettings;
      try {
        settings = await this.settings.read();
      } catch (error) {
        if (this.isCurrent(lease)) {
          this.recordSettingsFailure();
          this.logFailure('settings read', error);
        }
        throw error;
      }
      if (!this.isCurrent(lease)) return undefined;
      this.clearSettingsRetry();
      const acceptedLease = this.acceptReadSettings(settings, lease);
      if (!acceptedLease) return undefined;
      lease = acceptedLease;
      settings = this.latestSettings ?? settings;

      if (!settings.enabled && !options.dryRun) throw new VmStorageMaintenanceDisabledError();
      if (settings.enabled && lease.signal.aborted) {
        if (!this.isCurrent(lease)) return undefined;
        this.advanceGeneration(true);
        lease = this.captureLease();
      }
      const signal = settings.enabled ? lease.signal : undefined;
      if (signal?.aborted) return undefined;

      try {
        const result = await this.runner.runPass(settings, {
          trigger: 'manual',
          dryRun: options.dryRun,
          signal,
          mutationGuard: this.createMutationGuard(options.dryRun, lease),
          pressure: this.pressurePolicy.snapshot(),
          isCurrent: () => this.isCurrent(lease),
        });
        if (!options.dryRun && settings.enabled && this.isCurrent(lease) && !lease.signal.aborted) {
          this.lastPassAtMs = this.now();
          this.initialPassPending = false;
          this.heavyWorkDeferred = false;
          this.clearPassRetry();
        }
        return result;
      } catch (error) {
        if (settings.enabled && this.isCurrent(lease) && !lease.signal.aborted) this.recordPassFailure();
        this.logFailure('manual pass', error);
        throw error;
      }
    });

    try {
      const result = await operation;
      if (!result) throw new Error('VM storage maintenance pass did not complete.');
      return result;
    } finally {
      // Re-arm from current state even when this pass went stale: timers are never
      // armed while a pass is in flight, so the pass that ends must hand the slot on.
      this.rearmTimer();
    }
  }

  private createMutationGuard(allowDisabled: boolean, lease: VmStorageRetentionPassLease): VmStorageMutationGuard {
    return {
      assertAllowed: async() => {
        const latest = await this.settings.read();
        if (allowDisabled) return;
        if (!this.isCurrent(lease) || lease.signal.aborted) throw new VmStorageMaintenanceDisabledError();
        const latestLease = this.acceptReadSettings(latest, lease);
        if (!latestLease || latestLease.generation !== lease.generation || !latest.enabled) {
          throw new VmStorageMaintenanceDisabledError();
        }
      },
    };
  }

  /** Normal cadence: the constructor override, else `storage.maintenance.intervalMinutes`. */
  private normalIntervalMs(settings: VmStorageMaintenanceSettings): number {
    return this.tickMs ?? settings.maintenanceIntervalMs;
  }

  private heavyGraceMs(settings: VmStorageMaintenanceSettings): number {
    return this.heavyTaskGraceMs ?? settings.heavyTaskGraceMs;
  }

  private runIntervalMs(settings: VmStorageMaintenanceSettings, tier: VmStoragePressureTier): number {
    const normalMs = this.normalIntervalMs(settings);
    if (tier === 'normal') return normalMs;
    const tierIntervalMs = settings.pressureThreshold(tier).runIntervalMs;
    // Pressure only ever brings the pass forward; it never waits longer than normal.
    return Math.min(normalMs, Math.max(settings.pressureCooldownMs, tierIntervalMs));
  }

  private nextPassDeadline(settings: VmStorageMaintenanceSettings, nowMs: number): number {
    const deadline = this.initialPassPending
      ? this.initialPassAtMs
      : this.lastPassAtMs === undefined
        ? nowMs + this.normalIntervalMs(settings)
        : this.heavyWorkDeferred && this.pressurePolicy.isLowDisk()
          // A light-only startup pass left heavy work owed and the disk is now low:
          // run it at this pressure sample instead of a full tier interval later.
          ? this.lastPassAtMs
          : this.lastPassAtMs + this.runIntervalMs(settings, this.pressurePolicy.snapshot().tier);
    return this.passRetryNotBeforeMs === undefined ? deadline : Math.max(deadline, this.passRetryNotBeforeMs);
  }

  private armNextTimer(settings = this.latestSettings): void {
    // One owner: while a pass holds the admission slot, its completion re-arms the
    // timer. Arming here too would wake a second, redundant scheduled run mid-pass.
    if (!this.started || this.timer !== undefined || this.inFlight) return;
    const nowMs = this.now();
    let deadline: number;

    if (this.settingsRetryNotBeforeMs !== undefined) {
      // A failed settings read cannot safely authorize a pressure sample or a pass.
      deadline = this.settingsRetryNotBeforeMs;
    } else if (!settings) {
      return;
    } else if (!settings.enabled) {
      return;
    } else {
      deadline = this.nextPassDeadline(settings, nowMs);
      if (this.pressureSource) {
        deadline = Math.min(deadline, this.pressurePolicy.nextSampleAtMs(settings, nowMs));
      }
    }

    const token = ++this.timerToken;
    this.timer = this.timers.setTimeout(() => {
      if (this.timerToken !== token) return;
      this.timer = undefined;
      this.timerToken += 1;
      void this.runScheduled();
    }, Math.max(0, deadline - nowMs));
  }

  private rearmTimer(): void {
    if (!this.started) return;
    this.clearTimer();
    this.armNextTimer(this.latestSettings);
  }

  /** Claims the shared pass slot before the first awaited operation begins. */
  private track(operation: () => Promise<VmStorageRetentionPassResult | undefined>): Promise<VmStorageRetentionPassResult | undefined> {
    const current = Promise.resolve().then(operation);
    this.inFlight = current;
    void current.then(
      () => { if (this.inFlight === current) this.inFlight = undefined; },
      () => { if (this.inFlight === current) this.inFlight = undefined; },
    );
    return current;
  }

  private captureLease(): VmStorageRetentionPassLease {
    return { generation: this.generation, controller: this.cancellation, signal: this.cancellation.signal };
  }

  private isCurrent(lease: VmStorageRetentionPassLease): boolean {
    return lease.generation === this.generation && lease.controller === this.cancellation;
  }

  private advanceGeneration(enabled: boolean): void {
    this.generation += 1;
    this.cancellation.abort();
    if (enabled) this.cancellation = new AbortController();
  }

  private acceptReadSettings(
    settings: VmStorageMaintenanceSettings,
    lease: VmStorageRetentionPassLease,
  ): VmStorageRetentionPassLease | undefined {
    if (!this.isCurrent(lease)) return undefined;
    this.clearSettingsRetry();
    if (!this.sameSettings(this.latestSettings, settings)) {
      this.reschedule(settings);
      return this.captureLease();
    }
    this.latestSettings = settings;
    return lease;
  }

  private sameSettings(
    left: VmStorageMaintenanceSettings | undefined,
    right: VmStorageMaintenanceSettings,
  ): boolean {
    return left !== undefined && JSON.stringify(left.values) === JSON.stringify(right.values);
  }

  private samePressureSettings(
    left: VmStorageMaintenanceSettings,
    right: VmStorageMaintenanceSettings,
  ): boolean {
    const fields = [
      'pressureSampleIntervalSeconds',
      'pressureCooldownMinutes',
      'pressureHysteresisGb',
      'pressureRecoverySamples',
      'pressureTier80UsedPercent',
      'pressureTier90UsedPercent',
      'pressureTier95UsedPercent',
      'pressureTier80FreeGb',
      'pressureTier90FreeGb',
      'pressureTier95FreeGb',
      'pressureTier80RunIntervalMinutes',
      'pressureTier90RunIntervalMinutes',
      'pressureTier95RunIntervalMinutes',
    ] as const;
    return fields.every(field => left.values[field] === right.values[field]);
  }

  private recordSettingsFailure(): void {
    this.settingsRetryCount += 1;
    this.settingsRetryNotBeforeMs = this.now() + this.retryDelay(this.settingsRetryCount);
  }

  private clearSettingsRetry(): void {
    this.settingsRetryCount = 0;
    this.settingsRetryNotBeforeMs = undefined;
  }

  private recordPassFailure(): void {
    this.passRetryCount += 1;
    this.passRetryNotBeforeMs = this.now() + this.retryDelay(this.passRetryCount);
  }

  private clearPassRetry(): void {
    this.passRetryCount = 0;
    this.passRetryNotBeforeMs = undefined;
  }

  private retryDelay(failureCount: number): number {
    const exponent = Math.min(Math.max(0, failureCount - 1), 10);
    return Math.min(VM_STORAGE_RETENTION_RETRY_MAX_MS, VM_STORAGE_RETENTION_RETRY_BASE_MS * 2 ** exponent);
  }

  private logFailure(kind: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger.error(`[vm-storage-retention] ${kind} failed: ${detail}`);
  }

  /** Resolves when `pending` settles or after `limitMs`, whichever comes first. */
  private async settleWithin(pending: Promise<unknown> | undefined, limitMs: number): Promise<void> {
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>(resolve => { timer = this.timers.setTimeout(resolve, limitMs) });
    try {
      await Promise.race([pending.then(() => undefined, () => undefined), limit]);
    } finally {
      if (timer !== undefined) this.timers.clearTimeout(timer);
    }
  }

  private clearTimer(): void {
    this.timerToken += 1;
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }
}
