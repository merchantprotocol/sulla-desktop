// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type { VmStorageRetentionStateStore } from './VmStorageRetentionStateStore';
import {
  VmStorageMaintenanceDisabledError,
  type VmRetentionTask,
  type VmRetentionTaskResult,
  type VmRetentionTaskSchedule,
  type VmStorageRetentionLogger,
  type VmStorageRetentionPassResult,
  type VmStorageMutationGuard,
} from './VmStorageRetentionTypes';
import type { VmStoragePressureAssessment } from './VmStoragePressurePolicy';

export interface VmStorageRetentionPassRequest {
  trigger: 'scheduled' | 'manual';
  dryRun: boolean;
  /** Only `light` tasks run; heavy ones are skipped as `deferred-startup` (startup grace). */
  lightOnly?: boolean;
  /** Checked before every task; once aborted the remaining tasks are skipped as `cancelled`. */
  signal?: AbortSignal;
  /** Re-reads the master setting before every runnable task. */
  mutationGuard?: VmStorageMutationGuard;
  /** Most recent typed pressure observation, if an optional source is connected. */
  pressure?: VmStoragePressureAssessment;
  /** False when the scheduler generation that admitted this pass has been superseded. */
  isCurrent?: () => boolean;
}

/**
 * Runs one pass over the tasks in order. A task runs when it is enabled and
 * due (its interval since its last real run elapsed, a manual run, or the
 * pass already freed its `runWhenPassFreedBytes`). At a pressure tier the
 * interval shrinks to the tier's run interval (or `pressureIntervalMs`). One failing task never
 * stops the others. A pass can be cancelled between tasks (app shutdown) and
 * can be limited to light tasks (startup grace). Logs exactly one summary
 * line per pass.
 */
export class VmStorageRetentionRunner {
  constructor(
    private readonly tasks: readonly VmRetentionTask[],
    private readonly state: VmStorageRetentionStateStore,
    private readonly logger: VmStorageRetentionLogger,
    private readonly now: () => number = Date.now,
  ) {}

  async runPass(settings: VmStorageMaintenanceSettings, request: VmStorageRetentionPassRequest): Promise<VmStorageRetentionPassResult> {
    const storedState = await this.state.read();
    const state = { ...storedState, taskLastRunAt: { ...storedState.taskLastRunAt } };
    const startedAt = new Date(this.now()).toISOString();
    const results: VmRetentionTaskResult[] = [];
    let freed = 0;

    for (const task of this.tasks) {
      const started = this.now();
      if (request.signal?.aborted || request.isCurrent?.() === false) {
        results.push({ name: task.name, status: 'skipped', bytesFreed: 0, notes: ['cancelled'], durationMs: 0 });
        continue;
      }
      if (request.lightOnly && task.weight !== 'light') {
        results.push({ name: task.name, status: 'skipped', bytesFreed: 0, notes: ['deferred-startup'], durationMs: 0 });
        continue;
      }
      let schedule;
      try {
        schedule = task.schedule(settings);
      } catch {
        results.push({ name: task.name, status: 'failed', bytesFreed: 0, notes: ['schedule-failed'], durationMs: 0 });
        continue;
      }
      if (!schedule.enabled) {
        results.push({ name: task.name, status: 'skipped', bytesFreed: 0, notes: ['disabled'], durationMs: 0 });
        continue;
      }
      const last = state.taskLastRunAt[task.name] ?? 0;
      // Under a measured pressure tier a task is due at the sooner of its own
      // interval and the tier's run interval, so an early wake-up frees space.
      const intervalDue = started - last >= this.effectiveIntervalMs(settings, schedule, request.pressure);
      const freedDue = schedule.runWhenPassFreedBytes !== undefined && freed >= schedule.runWhenPassFreedBytes;
      if (request.trigger !== 'manual' && !intervalDue && !freedDue) {
        results.push({ name: task.name, status: 'skipped', bytesFreed: 0, notes: ['not-due'], durationMs: 0 });
        continue;
      }
      try {
        await request.mutationGuard?.assertAllowed();
        if (request.signal?.aborted || request.isCurrent?.() === false) {
          results.push({ name: task.name, status: 'skipped', bytesFreed: 0, notes: ['cancelled'], durationMs: this.now() - started });
          continue;
        }
        const receipt = await task.run({
          dryRun: request.dryRun,
          settings,
          freedSoFarBytes: freed,
          manual: request.trigger === 'manual',
          signal: request.signal,
          mutationGuard: request.mutationGuard,
          pressure: request.pressure,
        });
        const bytesFreed = Number.isFinite(receipt.bytesFreed) && receipt.bytesFreed > 0 ? Math.trunc(receipt.bytesFreed) : 0;
        results.push({ name: task.name, status: receipt.status, bytesFreed, notes: receipt.notes.slice(0, 40), durationMs: this.now() - started });
        if (!request.dryRun && !request.signal?.aborted && request.isCurrent?.() !== false) {
          freed += bytesFreed;
          if (receipt.status === 'completed') state.taskLastRunAt[task.name] = this.now();
        }
      } catch (error) {
        const maintenanceDisabled = error instanceof VmStorageMaintenanceDisabledError;
        const cancelled = request.signal?.aborted === true;
        results.push({
          name: task.name,
          status: maintenanceDisabled || cancelled ? 'skipped' : 'failed',
          bytesFreed: 0,
          notes: [cancelled ? 'cancelled' : maintenanceDisabled ? 'maintenance-disabled' : this.reason(error)],
          durationMs: this.now() - started,
        });
      }
    }

    const result: VmStorageRetentionPassResult = {
      startedAt,
      finishedAt: new Date(this.now()).toISOString(),
      trigger: request.trigger,
      dryRun: request.dryRun,
      totalBytesFreed: request.dryRun ? results.reduce((sum, item) => sum + item.bytesFreed, 0) : freed,
      tasks: results,
    };
    // Dry-runs and superseded generations never commit runner state.
    if (!request.dryRun && !request.signal?.aborted && request.isCurrent?.() !== false) {
      state.lastRun = result;
      try { await this.state.write(state, () => !request.signal?.aborted && request.isCurrent?.() !== false) } catch (error) { this.logger.warn(`VM storage retention state write failed: ${ this.reason(error) }`) }
    }
    this.logger.info(this.summaryLine(result));
    return result;
  }

  private effectiveIntervalMs(
    settings: VmStorageMaintenanceSettings,
    schedule: VmRetentionTaskSchedule,
    pressure: VmStoragePressureAssessment | undefined,
  ): number {
    const tier = pressure?.tier ?? 'normal';
    const pressureIntervalMs = schedule.pressureIntervalMs;
    if (tier !== 'normal' && pressureIntervalMs !== undefined && Number.isFinite(pressureIntervalMs) && pressureIntervalMs >= 0) {
      return Math.min(schedule.intervalMs, pressureIntervalMs, settings.pressureAdjustedIntervalMs(schedule.intervalMs, tier));
    }
    return settings.pressureAdjustedIntervalMs(schedule.intervalMs, tier);
  }

  summaryLine(result: VmStorageRetentionPassResult): string {
    const parts = result.tasks
      .filter(task => task.status !== 'skipped' || !task.notes.includes('not-due'))
      .map(task => `${ task.name }=${ task.status }:${ task.bytesFreed }B${ this.noteSuffix(task) }`);
    return `[vm-storage-retention] ${ result.dryRun ? 'dry-run ' : '' }${ result.trigger } pass freed ${ result.totalBytesFreed }B in ${ Date.parse(result.finishedAt) - Date.parse(result.startedAt) }ms: ${ parts.join(' ') || 'no tasks due' }`;
  }

  /**
   * Why a step did what it did, in brackets: the first note (blocked/failed also get
   * the second, which carries the concrete blocker). Kept on the single pass line.
   */
  private noteSuffix(task: VmRetentionTaskResult): string {
    const count = task.status === 'blocked' || task.status === 'failed' ? 2 : 1;
    const notes = task.notes
      .slice(0, count)
      .map(note => String(note).replace(/\s+/g, ' ').trim().slice(0, 160))
      .filter(Boolean);
    return notes.length ? `[${ notes.join(',') }]` : '';
  }

  private reason(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    return `error:${ text.replace(/\s+/g, ' ').slice(0, 160) }`;
  }
}
