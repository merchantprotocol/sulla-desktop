// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type { VmStorageRetentionPassRequest } from './VmStorageRetentionRunner';
import type { VmStorageRetentionLogger, VmStorageRetentionPassResult } from './VmStorageRetentionTypes';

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
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

/**
 * First pass about two minutes after start, then an hourly tick; each task
 * decides whether it is due from its own interval setting. Scheduled passes
 * inside the heavy-task grace after start run only light tasks, so the I/O
 * heavy work never competes with app startup. Single-flight: overlapping
 * ticks join the running pass, a manual run waits for it and then runs.
 * Settings changes take effect without a restart. stop() cancels the running
 * pass between tasks and waits for it only briefly.
 */
export class VmStorageRetentionScheduler {
  private startupTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<VmStorageRetentionPassResult | undefined>;
  private unsubscribe?: () => void;
  private started = false;
  private startedAtMs = 0;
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
  ) {}

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.startedAtMs = this.now();
    if (this.cancellation.signal.aborted) this.cancellation = new AbortController();
    this.unsubscribe = this.settings.onChange(settings => this.reschedule(settings));
    this.reschedule(await this.settings.read());
  }

  async stop(): Promise<void> {
    this.started = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearTimers();
    this.cancellation.abort();
    await this.settleWithin(this.inFlight, this.stopWaitMs);
  }

  /** Arms or disarms the timers for the given settings. */
  reschedule(settings: VmStorageMaintenanceSettings): void {
    if (!this.started) return;
    if (!settings.enabled) {
      if (this.startupTimer || this.intervalTimer) this.logger.info('[vm-storage-retention] Scheduled maintenance disabled in settings.');
      this.clearTimers();
      return;
    }
    if (this.startupTimer || this.intervalTimer) return; // Intervals are read per pass; nothing to re-arm.
    this.logger.info(`[vm-storage-retention] Scheduled: first pass in ${ this.startupDelayMs }ms, then every ${ this.tickMs }ms.`);
    this.startupTimer = this.timers.setTimeout(() => {
      this.startupTimer = undefined;
      void this.runScheduled();
    }, this.startupDelayMs);
    this.intervalTimer = this.timers.setInterval(() => { void this.runScheduled() }, this.tickMs);
  }

  async runScheduled(): Promise<VmStorageRetentionPassResult | undefined> {
    if (this.inFlight) return this.inFlight;
    return this.track(async() => {
      const settings = await this.settings.read();
      if (!settings.enabled) return undefined;
      const lightOnly = this.now() - this.startedAtMs < this.heavyTaskGraceMs;
      return this.runner.runPass(settings, { trigger: 'scheduled', dryRun: false, lightOnly, signal: this.cancellation.signal });
    });
  }

  /** User-initiated pass: runs every enabled task now, or reports what it would do. */
  async runNow(options: { dryRun: boolean }): Promise<VmStorageRetentionPassResult> {
    while (this.inFlight) await this.inFlight;
    const result = await this.track(async() => this.runner.runPass(await this.settings.read(), { trigger: 'manual', dryRun: options.dryRun, signal: this.cancellation.signal }));
    if (!result) throw new Error('VM storage maintenance pass did not complete.');
    return result;
  }

  private async track(operation: () => Promise<VmStorageRetentionPassResult | undefined>): Promise<VmStorageRetentionPassResult | undefined> {
    const current = Promise.resolve().then(operation).catch(error => {
      this.logger.error(`[vm-storage-retention] Pass failed: ${ error instanceof Error ? error.message : String(error) }`);
      return undefined;
    });
    this.inFlight = current;
    try {
      return await current;
    } finally {
      if (this.inFlight === current) this.inFlight = undefined;
    }
  }

  /** Resolves when `pending` settles or after `limitMs`, whichever comes first. */
  private async settleWithin(pending: Promise<unknown> | undefined, limitMs: number): Promise<void> {
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>(resolve => { timer = this.timers.setTimeout(resolve, limitMs) });
    try {
      await Promise.race([pending.then(() => undefined, () => undefined), limit]);
    } finally {
      if (timer) this.timers.clearTimeout(timer);
    }
  }

  private clearTimers(): void {
    if (this.startupTimer) this.timers.clearTimeout(this.startupTimer);
    if (this.intervalTimer) this.timers.clearInterval(this.intervalTimer);
    this.startupTimer = undefined;
    this.intervalTimer = undefined;
  }
}
