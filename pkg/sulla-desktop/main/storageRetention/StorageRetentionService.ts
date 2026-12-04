// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DataDiskHealthStatus } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import type {
  StorageRetentionCategoryAdapter,
  StorageRetentionCleanupAuthority,
  StorageRetentionDiskSnapshot,
  StorageRetentionPressureTier,
  StorageRetentionRunReceipt,
  StorageRetentionTrigger,
} from './StorageRetentionContracts';
import type { StorageRetentionState, StorageRetentionStateRepository } from './StorageRetentionPolicy';
import { StorageRetentionAdapterRegistry } from './StorageRetentionAdapterRegistry';
import { StorageRetentionPassRunner, STORAGE_RETENTION_MAX_PASS_DURATION_MS } from './StorageRetentionPassRunner';
import { StorageRetentionPlanExecutor } from './StorageRetentionPlanExecutor';
import { StorageRetentionPressureController } from './StorageRetentionPressureController';
import { StorageRetentionStateManager } from './StorageRetentionStateManager';

export { StorageRetentionPressureController };

const HOUR_MS = 60 * 60 * 1000;
const PRESSURE_POLL_MS = 60 * 1000;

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

/** Owns scheduling, overlap exclusion, shutdown and the bounded pass coordinator. */
export class StorageRetentionService {
  static readonly SHUTDOWN_TIMEOUT_MS = STORAGE_RETENTION_MAX_PASS_DURATION_MS * 2;

  private readonly adapters: StorageRetentionAdapterRegistry;
  private readonly pressure: StorageRetentionPressureController;
  private readonly state: StorageRetentionStateManager;
  private readonly runner: StorageRetentionPassRunner;
  private readonly timers: StorageRetentionTimers;
  private started = false;
  private adaptersSealed = false;
  private hourlyTimer: TimerHandle | undefined;
  private pressureTimer: TimerHandle | undefined;
  private inFlight: Promise<StorageRetentionRunReceipt> | undefined;
  private activeAbortController: AbortController | undefined;

  constructor(private readonly dependencies: StorageRetentionServiceDependencies) {
    this.timers = dependencies.timers ?? {
      setInterval: (callback, delayMs) => setInterval(callback, delayMs),
      clearInterval: handle => clearInterval(handle),
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: handle => clearTimeout(handle),
    };
    this.adapters = new StorageRetentionAdapterRegistry();
    this.pressure = new StorageRetentionPressureController();
    this.state = new StorageRetentionStateManager(dependencies.repository);
    this.runner = new StorageRetentionPassRunner(
      dependencies,
      this.adapters,
      this.pressure,
      this.state,
      new StorageRetentionPlanExecutor(dependencies.cleanup, dependencies.now),
    );
    for (const adapter of dependencies.adapters ?? []) this.registerAdapter(adapter);
  }

  /** The composition root registers typed owner adapters before the first pass can start. */
  registerAdapter(adapter: StorageRetentionCategoryAdapter): void {
    if (this.adaptersSealed) throw new Error('Storage-retention adapters must be registered before first start');
    this.adapters.register(adapter);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.adaptersSealed = true;
    this.hourlyTimer = this.timers.setInterval(() => { void this.run('hourly').catch(() => undefined); }, HOUR_MS);
    this.pressureTimer = this.timers.setInterval(() => { void this.checkDiskPressure().catch(() => undefined); }, PRESSURE_POLL_MS);
    this.unref(this.hourlyTimer);
    this.unref(this.pressureTimer);
    if (this.inFlight) {
      void this.runAfterCurrent('startup', () => this.started).catch(() => undefined);
    } else {
      void this.run('startup').catch(() => undefined);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.hourlyTimer !== undefined) this.timers.clearInterval(this.hourlyTimer);
    if (this.pressureTimer !== undefined) this.timers.clearInterval(this.pressureTimer);
    this.hourlyTimer = undefined;
    this.pressureTimer = undefined;
    this.activeAbortController?.abort();
    try {
      await this.inFlight;
    } catch {
      // Lifecycle shutdown must wait until a pending owner operation settles.
    }
  }

  /** Explicit one-pass entry point used by startup, the hourly timer, pressure, and focused tests. */
  run(trigger: StorageRetentionTrigger = 'manual'): Promise<StorageRetentionRunReceipt> {
    return this.beginRun(trigger);
  }

  /** Queue a startup reconciliation after an abort-aware pass has fully settled. */
  async runAfterCurrent(
    trigger: StorageRetentionTrigger,
    shouldRun: () => boolean = () => true,
  ): Promise<StorageRetentionRunReceipt | undefined> {
    const current = this.inFlight;
    if (current) {
      try {
        await current;
      } catch {
        // A later pass can still reconcile state after a failed pass.
      }
    }
    if (!shouldRun()) return undefined;
    return this.beginRun(trigger);
  }

  /** Re-sample after backend health events; unknown measurements never authorize cleanup. */
  async checkDiskPressure(): Promise<StorageRetentionRunReceipt | undefined> {
    if (!this.started) return undefined;
    const { disk, observation } = await this.runner.observePressure();
    if (!this.started || !observation.shouldSweep) return undefined;
    return this.beginRun('disk-pressure', disk, observation.tier);
  }

  getState(): Promise<StorageRetentionState> {
    return this.state.getState();
  }

  updatePolicy(input: unknown): Promise<StorageRetentionState['policy']> {
    return this.state.updatePolicy(input);
  }

  private beginRun(
    trigger: StorageRetentionTrigger,
    suppliedDisk?: StorageRetentionDiskSnapshot,
    suppliedTier?: StorageRetentionPressureTier,
  ): Promise<StorageRetentionRunReceipt> {
    if (this.inFlight) return Promise.resolve(this.runner.overlapReceipt(trigger));

    const started = this.dependencies.now();
    const controller = new AbortController();
    const deadlineAt = started.getTime() + STORAGE_RETENTION_MAX_PASS_DURATION_MS;
    this.activeAbortController = controller;
    const deadlineTimer = this.timers.setTimeout(() => controller.abort(), STORAGE_RETENTION_MAX_PASS_DURATION_MS);
    const execution = this.runner.run(trigger, suppliedDisk, suppliedTier, started, controller, deadlineAt);
    const run = execution.finally(() => {
      this.timers.clearTimeout(deadlineTimer);
      if (this.inFlight === run) this.inFlight = undefined;
      if (this.activeAbortController === controller) this.activeAbortController = undefined;
    });
    this.inFlight = run;
    return run;
  }

  private unref(timer: TimerHandle): void {
    (timer as TimerHandle & { unref?: () => void }).unref?.();
  }
}
