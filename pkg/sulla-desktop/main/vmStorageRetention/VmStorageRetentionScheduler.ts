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

/**
 * Owns a single queued timer. It samples optional pressure on its configured
 * cadence, runs normal work hourly and shortens the same timer's deadline for
 * sustained pressure tiers. Disabling maintenance clears that timer and aborts
 * the active pass; the runner's guard re-reads the master switch before every task.
 */
export class VmStorageRetentionScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<VmStorageRetentionPassResult | undefined>;
  private unsubscribe?: () => void;
  private started = false;
  private startedAtMs = 0;
  private initialPassAtMs = 0;
  private initialPassPending = false;
  private lastPassAtMs?: number;
  private latestSettings?: VmStorageMaintenanceSettings;
  private cancellation = new AbortController();

  constructor(
    private readonly runner: VmStorageRetentionPassRunner,
    private readonly settings: VmStorageSettingsSource,
    private readonly logger: VmStorageRetentionLogger,
    private readonly startupDelayMs = VM_STORAGE_RETENTION_STARTUP_DELAY_MS,
    private readonly tickMs = VM_STORAGE_RETENTION_TICK_MS,
    private readonly timers: VmStorageRetentionTimers = {
      setTimeout:    (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout:  timer => clearTimeout(timer),
      setInterval:   (callback, milliseconds) => setInterval(callback, milliseconds),
      clearInterval: timer => clearInterval(timer),
    },
    private readonly heavyTaskGraceMs = VM_STORAGE_RETENTION_HEAVY_TASK_GRACE_MS,
    private readonly stopWaitMs = VM_STORAGE_RETENTION_STOP_WAIT_MS,
    private readonly now: () => number = Date.now,
    private readonly pressureSource?: VmStoragePressureSource,
    private readonly pressurePolicy = new VmStoragePressurePolicy(),
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.startedAtMs = this.now();
    this.initialPassAtMs = this.startedAtMs + this.startupDelayMs;
    this.initialPassPending = true;
    this.lastPassAtMs = undefined;
    this.latestSettings = undefined;
    this.pressurePolicy.reset();
    if (this.cancellation.signal.aborted) this.cancellation = new AbortController();
    this.unsubscribe = this.settings.onChange(settings => this.reschedule(settings));
    this.reschedule(await this.settings.read());
  }

  async stop(): Promise<void> {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearTimer();
    this.cancellation.abort();
    await this.settleWithin(this.inFlight, this.stopWaitMs);
    this.pressurePolicy.reset();
    this.latestSettings = undefined;
  }

  /** Arms, re-arms, or disarms the single queue timer for the latest settings. */
  reschedule(settings: VmStorageMaintenanceSettings): void {
    const previousSettings = this.latestSettings;
    this.latestSettings = settings;
    if (!this.started) return;

    if (!settings.enabled) {
      if (this.timer !== undefined || this.inFlight) this.logger.info('[vm-storage-retention] Scheduled maintenance disabled in settings.');
      this.clearTimer();
      this.cancellation.abort();
      this.pressurePolicy.reset();
      this.initialPassPending = true;
      this.lastPassAtMs = undefined;
      return;
    }

    if (this.cancellation.signal.aborted) this.cancellation = new AbortController();
    if (previousSettings && !previousSettings.enabled) {
      this.initialPassPending = true;
      this.initialPassAtMs = this.now() + this.startupDelayMs;
      this.lastPassAtMs = undefined;
      this.pressurePolicy.reset();
    }

    const changed = previousSettings !== undefined
      && JSON.stringify(previousSettings.values) !== JSON.stringify(settings.values);
    if (this.timer !== undefined && !changed) return;
    this.clearTimer();
    if (this.timer === undefined) this.armNextTimer(settings);
  }

  async runScheduled(): Promise<VmStorageRetentionPassResult | undefined> {
    const operation = this.inFlight ?? this.track(async() => {
      let settings = await this.settings.read();
      this.latestSettings = settings;
      if (!settings.enabled) {
        this.reschedule(settings);
        return undefined;
      }
      if (this.cancellation.signal.aborted) this.cancellation = new AbortController();

      if (this.pressureSource && this.pressurePolicy.isSampleDue(settings, this.now())) {
        const sampledAtMs = this.now();
        let reading: VmStoragePressureDiskReading;
        try {
          reading = await this.pressureSource.read();
        } catch {
          reading = { status: 'unknown', totalBytes: null, freeBytes: null, observedAtMs: sampledAtMs };
        }
        this.pressurePolicy.observe(reading, settings, this.now());
      }

      settings = await this.settings.read();
      this.latestSettings = settings;
      if (!settings.enabled) {
        this.reschedule(settings);
        return undefined;
      }
      if (this.cancellation.signal.aborted) return undefined;

      const nowMs = this.now();
      const pressure = this.pressurePolicy.snapshot();
      const intervalMs = this.runIntervalMs(settings, pressure.tier);
      const due = this.initialPassPending
        ? nowMs >= this.initialPassAtMs
        : this.lastPassAtMs === undefined || nowMs >= this.lastPassAtMs + intervalMs;
      if (!due) return undefined;

      const lightOnly = nowMs - this.startedAtMs < this.heavyTaskGraceMs;
      const mutationGuard = this.createMutationGuard(false);
      const result = await this.runner.runPass(settings, {
        trigger: 'scheduled',
        dryRun: false,
        lightOnly,
        signal: this.cancellation.signal,
        mutationGuard,
        pressure,
      });
      this.lastPassAtMs = this.now();
      this.initialPassPending = false;
      return result;
    });

    try {
      return await operation;
    } finally {
      if (this.started && this.latestSettings?.enabled) this.armNextTimer(this.latestSettings);
    }
  }

  /** User-initiated pass: runs enabled tasks now, or safely reports a dry run. */
  async runNow(options: { dryRun: boolean }): Promise<VmStorageRetentionPassResult> {
    let settings = await this.settings.read();
    if (!settings.enabled && !options.dryRun) throw new VmStorageMaintenanceDisabledError();
    while (this.inFlight) await this.inFlight;

    settings = await this.settings.read();
    if (!settings.enabled && !options.dryRun) throw new VmStorageMaintenanceDisabledError();
    if (settings.enabled && this.cancellation.signal.aborted) this.cancellation = new AbortController();

    const signal = settings.enabled ? this.cancellation.signal : undefined;
    const mutationGuard = this.createMutationGuard(options.dryRun);
    const result = await this.track(async() => this.runner.runPass(settings, {
      trigger: 'manual',
      dryRun: options.dryRun,
      signal,
      mutationGuard,
      pressure: this.pressurePolicy.snapshot(),
    }));
    if (!result) throw new Error('VM storage maintenance pass did not complete.');
    if (!options.dryRun) {
      this.lastPassAtMs = this.now();
      this.initialPassPending = false;
      this.rearmTimer();
    }
    return result;
  }

  private createMutationGuard(allowDisabled: boolean): VmStorageMutationGuard {
    return {
      assertAllowed: async() => {
        const latest = await this.settings.read();
        if (!latest.enabled && !allowDisabled) throw new VmStorageMaintenanceDisabledError();
      },
    };
  }

  private runIntervalMs(settings: VmStorageMaintenanceSettings, tier: VmStoragePressureTier): number {
    if (tier === 'normal') return this.tickMs;
    const tierIntervalMs = settings.pressureThreshold(tier).runIntervalMs;
    return Math.max(settings.pressureCooldownMs, tierIntervalMs);
  }

  private armNextTimer(settings: VmStorageMaintenanceSettings): void {
    if (!this.started || !settings.enabled || this.timer !== undefined) return;
    const nowMs = this.now();
    let deadline = this.initialPassPending
      ? this.initialPassAtMs
      : this.lastPassAtMs === undefined
        ? nowMs + this.tickMs
        : this.lastPassAtMs + this.runIntervalMs(settings, this.pressurePolicy.snapshot().tier);
    if (this.pressureSource) deadline = Math.min(deadline, this.pressurePolicy.nextSampleAtMs(settings, nowMs));
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      void this.runScheduled();
    }, Math.max(0, deadline - nowMs));
  }

  private rearmTimer(): void {
    if (!this.started || !this.latestSettings?.enabled) return;
    this.clearTimer();
    this.armNextTimer(this.latestSettings);
  }

  private track(operation: () => Promise<VmStorageRetentionPassResult | undefined>): Promise<VmStorageRetentionPassResult | undefined> {
    const current = Promise.resolve().then(operation).catch(error => {
      this.logger.error(`[vm-storage-retention] Pass failed: ${ error instanceof Error ? error.message : String(error) }`);
      return undefined;
    });
    this.inFlight = current;
    void current.finally(() => {
      if (this.inFlight === current) this.inFlight = undefined;
    });
    return current;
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
    if (this.timer !== undefined) this.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }
}
