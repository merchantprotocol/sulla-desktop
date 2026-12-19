// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import type { DockerImageRetentionAdapter, DockerImageRetentionOwnerApi } from '../../../main/storageRetentionAdapters/DockerImageRetentionAdapter';
import type { RetentionAdapterContext } from '../../../main/storageRetentionAdapters/StorageRetentionAdapterPort';
import { DockerBuildCachePruneTask } from '../../../main/vmStorageRetention/DockerBuildCachePruneTask';
import { DockerImageRetentionTask } from '../../../main/vmStorageRetention/DockerImageRetentionTask';
import type { GuestScriptRunner } from '../../../main/vmStorageRetention/GuestShellScripts';
import { ManagedImageGenerationPolicy } from '../../../main/vmStorageRetention/ManagedImageGenerationPolicy';
import { ReadySullaSettingsBackend } from '../../../main/vmStorageRetention/ReadySullaSettingsBackend';
import { VmStorageMaintenanceSettings, VM_STORAGE_MAINTENANCE_SETTING_KEYS } from '../../../main/vmStorageRetention/VmStorageMaintenanceSettings';
import { VmStorageMaintenanceSettingsStore } from '../../../main/vmStorageRetention/VmStorageMaintenanceSettingsStore';
import type { VmStoragePressureAssessment, VmStoragePressureTier } from '../../../main/vmStorageRetention/VmStoragePressurePolicy';
import { VmStorageRetentionRunner, type VmStorageRetentionPassRequest } from '../../../main/vmStorageRetention/VmStorageRetentionRunner';
import { VmStorageRetentionScheduler, type VmStorageRetentionTimers } from '../../../main/vmStorageRetention/VmStorageRetentionScheduler';
import { VmStorageRetentionStateStore } from '../../../main/vmStorageRetention/VmStorageRetentionStateStore';
import type { VmRetentionTask } from '../../../main/vmStorageRetention/VmStorageRetentionTypes';

const GiB = 1024 ** 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse('2026-12-16T12:00:00Z');
const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const passResult = { startedAt: '', finishedAt: '', trigger: 'scheduled' as const, dryRun: false, totalBytesFreed: 0, tasks: [] };

const pressure = (tier: VmStoragePressureTier): VmStoragePressureAssessment => ({
  status: 'measured', tier, totalBytes: 100 * GiB, freeBytes: 4 * GiB, usedPercent: 96, observedAtMs: NOW, sampledAtMs: NOW,
});

/** An hourly task that last ran `minutesAgo` minutes before NOW. */
function hourlyTaskRunner(minutesAgo: number) {
  const run = vi.fn(async() => ({ status: 'completed' as const, bytesFreed: 5 * GiB, notes: [] }));
  const task: VmRetentionTask = { name: 'hourly-cleanup', weight: 'light', schedule: () => ({ enabled: true, intervalMs: HOUR }), run };
  const state = new VmStorageRetentionStateStore('/unused/vm-storage-retention-state.json');
  vi.spyOn(state, 'read').mockResolvedValue({ version: 1, taskLastRunAt: { 'hourly-cleanup': NOW - minutesAgo * MINUTE }, lastRun: null });
  vi.spyOn(state, 'write').mockResolvedValue();
  return { run, runner: new VmStorageRetentionRunner([task], state, logger, () => NOW) };
}

class FakeTimers implements VmStorageRetentionTimers {
  readonly armed: number[] = [];
  setTimeout(_callback: () => void, milliseconds: number): ReturnType<typeof setTimeout> {
    this.armed.push(milliseconds);
    return { cancelled: false } as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(): void {}
  setInterval(): ReturnType<typeof setInterval> { throw new Error('scheduler must use one timeout') }
  clearInterval(): void { throw new Error('scheduler must use one timeout') }
}

describe('storage pressure escalation frees space sooner', () => {
  // Story: At 95% VM disk the existing hourly maintenance actually runs its tasks again within the tier cadence
  // Asked: 2026-12-15 · Source: hourly storage sweep review M1 / ACCEPTANCE S7
  // Catches: a pressure wake-up recording every task as not-due and freeing 0 bytes
  it('runs an hourly task last run 20 minutes ago at tier95, but not at normal pressure', async() => {
    const settings = VmStorageMaintenanceSettings.defaults();

    const atNormal = hourlyTaskRunner(20);
    const normal = await atNormal.runner.runPass(settings, { trigger: 'scheduled', dryRun: false, pressure: pressure('normal') });
    expect(normal.tasks).toMatchObject([{ name: 'hourly-cleanup', status: 'skipped', notes: ['not-due'] }]);
    expect(atNormal.run).not.toHaveBeenCalled();

    const atTier95 = hourlyTaskRunner(20);
    const urgent = await atTier95.runner.runPass(settings, { trigger: 'scheduled', dryRun: false, pressure: pressure('tier95') });
    expect(urgent.tasks).toMatchObject([{ name: 'hourly-cleanup', status: 'completed', bytesFreed: 5 * GiB }]);
    expect(urgent.totalBytesFreed).toBe(5 * GiB);
    expect(atTier95.run).toHaveBeenCalledWith(expect.objectContaining({ pressure: expect.objectContaining({ tier: 'tier95' }) }));
  });

  // Story: The first pressure tier is faster than the normal hourly cadence with default settings
  // Asked: 2026-12-15 · Source: hourly storage sweep review M1
  // Catches: tier80 defaulting to the same 60 minutes as normal, so 80% changes nothing
  it('runs an hourly task 50 minutes after its last run at tier80, and still waits at tier80 after 30 minutes', async() => {
    const settings = VmStorageMaintenanceSettings.defaults();
    const due = hourlyTaskRunner(50);
    await due.runner.runPass(settings, { trigger: 'scheduled', dryRun: false, pressure: pressure('tier80') });
    expect(due.run).toHaveBeenCalledOnce();

    const early = hourlyTaskRunner(30);
    await early.runner.runPass(settings, { trigger: 'scheduled', dryRun: false, pressure: pressure('tier80') });
    expect(early.run).not.toHaveBeenCalled();
  });

  // Story: The image cleanup adapter sees the real pressure tier and disk reading of the pass
  // Asked: 2026-12-15 · Source: hourly storage sweep review M1
  // Catches: DockerImageRetentionTask hard-coding pressureTier 'normal' and an unknown disk
  it('passes the measured tier and disk to the digest image adapter', async() => {
    const seen: RetentionAdapterContext[] = [];
    const owner = {
      inspect: async() => ({
        complete: true, observedAt: '2026-12-16T12:00:00Z', usedBytes: 0, images: [], containers: [], blockers: [],
        pins: { complete: true, managedRepositories: [], references: [], imageIds: [] },
      }),
    } as unknown as DockerImageRetentionOwnerApi;
    const adapter = {
      inspect: vi.fn(async(context: RetentionAdapterContext) => { seen.push(context); return { status: 'measured', usedBytes: 0, safelyReclaimableBytes: 0, protectedBytes: 0, blockers: [], observedAt: '' } }),
      plan: vi.fn(async() => undefined),
      execute: vi.fn(),
    } as unknown as DockerImageRetentionAdapter;
    const task = new DockerImageRetentionTask(owner, adapter, new ManagedImageGenerationPolicy({ repositoryOf: () => undefined }), { run: vi.fn(async() => '') }, () => NOW);

    await task.run({ dryRun: false, settings: VmStorageMaintenanceSettings.defaults(), freedSoFarBytes: 0, manual: false, pressure: pressure('tier95') });

    expect(seen[0]).toMatchObject({ pressureTier: '95', disk: { status: 'measured', totalBytes: 100 * GiB, freeBytes: 4 * GiB, usedPercent: 96 } });
  });

  // Story: At 90% and 95% the build-cache prune keeps only the pressure floor so it frees more
  // Asked: 2026-12-15 · Source: hourly storage sweep review M1 / S8
  // Catches: the build cache keeping its normal 2 GB reserve while the disk is nearly full
  it('prunes the build cache down to storage.pressure.buildCacheKeepGb at tier90 and keeps the normal reserve otherwise', async() => {
    const keeps: string[] = [];
    const scripts = { run: vi.fn(async(_name: string, _script: string, args: string[]) => { keeps.push(args[0]); return 'Total: 1GB' }) } as unknown as GuestScriptRunner;
    const task = new DockerBuildCachePruneTask(scripts);
    const settings = VmStorageMaintenanceSettings.fromStored({ buildCacheKeepGb: 2, pressureBuildCacheKeepGb: 0.5 });

    await task.run({ dryRun: false, settings, freedSoFarBytes: 0, manual: false, pressure: pressure('normal') });
    await task.run({ dryRun: false, settings, freedSoFarBytes: 0, manual: false, pressure: pressure('tier90') });

    expect(keeps).toEqual([String(2 * GiB), String(0.5 * GiB)]);
  });
});

describe('maintenance cadence settings', () => {
  // Story: The normal maintenance cadence and the heavy-task startup grace are storage.* settings
  // Asked: 2026-12-15 · Source: hourly storage sweep review S3 / ACCEPTANCE S8
  // Catches: hard-coded 60-minute ticks and 30-minute grace that the user cannot change
  it('arms the next pass from storage.maintenance.intervalMinutes and applies heavyTaskGraceMinutes', async() => {
    const runPass = vi.fn(async(_settings: VmStorageMaintenanceSettings, _request: VmStorageRetentionPassRequest) => passResult);
    const configured = VmStorageMaintenanceSettings.fromStored({ maintenanceIntervalMinutes: 20, heavyTaskGraceMinutes: 0 });
    const timers = new FakeTimers();
    const scheduler = new VmStorageRetentionScheduler({ runPass }, { read: async() => configured, onChange: () => () => undefined },
      logger, 0, undefined, timers, undefined, 1, () => NOW);

    await scheduler.start();
    await scheduler.runScheduled();

    expect(runPass).toHaveBeenCalledOnce();
    expect(runPass.mock.calls[0][1]).toMatchObject({ lightOnly: false });
    expect(timers.armed.at(-1)).toBe(20 * MINUTE);
    await scheduler.stop();
  });

  // Story: Until the settings database is loaded, maintenance never runs on code defaults
  // Asked: 2026-12-15 · Source: hourly storage sweep review S1
  // Catches: a pass running with storage.maintenance.enabled=true defaults although the user turned it off
  it('treats not-ready settings as a read failure, retries, then honours a stored disable', async() => {
    const clock = { now: NOW };
    const stored: Record<string, unknown> = { [VM_STORAGE_MAINTENANCE_SETTING_KEYS.maintenanceEnabled]: false };
    const model = {
      ready: false,
      get: vi.fn(async(property: string, fallback: unknown) => property in stored ? stored[property] : fallback),
      set: vi.fn(async() => undefined),
    };
    const store = new VmStorageMaintenanceSettingsStore(new ReadySullaSettingsBackend(model));
    const runPass = vi.fn(async() => passResult);
    const scheduler = new VmStorageRetentionScheduler({ runPass }, store, logger, 0, HOUR, new FakeTimers(), 0, 1, () => clock.now);

    await scheduler.start();
    await scheduler.runScheduled();
    expect(model.get).not.toHaveBeenCalled();
    expect(runPass).not.toHaveBeenCalled();

    model.ready = true;
    clock.now += 10 * MINUTE;
    await scheduler.runScheduled();
    expect(model.get).toHaveBeenCalled();
    expect(runPass).not.toHaveBeenCalled();

    stored[VM_STORAGE_MAINTENANCE_SETTING_KEYS.maintenanceEnabled] = true;
    clock.now += 10 * MINUTE;
    await scheduler.runScheduled();
    expect(runPass).toHaveBeenCalledOnce();
    await scheduler.stop();
  });
});
