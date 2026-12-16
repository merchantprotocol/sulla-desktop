// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { GuestDataDiskPressureSource } from '../../../main/vmStorageRetention/GuestDataDiskPressureSource';
import { VmStorageMaintenanceSettings } from '../../../main/vmStorageRetention/VmStorageMaintenanceSettings';
import { VmStorageMaintenanceSettingReadError, VmStorageMaintenanceSettingsStore } from '../../../main/vmStorageRetention/VmStorageMaintenanceSettingsStore';
import { VmStoragePressurePolicy, type VmStoragePressureDiskReading } from '../../../main/vmStorageRetention/VmStoragePressurePolicy';
import type { VmStorageRetentionPassRequest } from '../../../main/vmStorageRetention/VmStorageRetentionRunner';
import { VmStorageRetentionScheduler, type VmStorageRetentionTimers } from '../../../main/vmStorageRetention/VmStorageRetentionScheduler';
import { VmStorageMaintenanceDisabledError } from '../../../main/vmStorageRetention/VmStorageRetentionTypes';

const GiB = 1024 ** 3;
const result = { startedAt: '', finishedAt: '', trigger: 'manual' as const, dryRun: false, totalBytesFreed: 0, tasks: [] };
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const settings = (patch: Record<string, unknown> = {}) => VmStorageMaintenanceSettings.fromStored({
  pressureSampleIntervalSeconds: 1,
  pressureCooldownMinutes: 1,
  pressureHysteresisGb: 1,
  pressureRecoverySamples: 2,
  ...patch,
});

class FakeTimers implements VmStorageRetentionTimers {
  pending: Array<{ callback: () => void; milliseconds: number; cancelled: boolean }> = [];
  private readonly armWaiters: Array<() => void> = [];
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout> {
    const timer = { callback, milliseconds, cancelled: false };
    this.pending.push(timer);
    this.armWaiters.shift()?.();
    return timer as unknown as ReturnType<typeof setTimeout>;
  }
  waitForNextArm(): Promise<void> { return new Promise(resolve => this.armWaiters.push(resolve)); }
  clearTimeout(timer: ReturnType<typeof setTimeout>): void { (timer as unknown as { cancelled: boolean }).cancelled = true; }
  setInterval(): ReturnType<typeof setInterval> { throw new Error('scheduler must use one timeout'); }
  clearInterval(): void { throw new Error('scheduler must use one timeout'); }
  take(): { callback: () => void; milliseconds: number } {
    const timer = this.pending.find(item => !item.cancelled);
    if (!timer) throw new Error('no armed timer');
    timer.cancelled = true;
    return timer;
  }
}

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// Story: Jonathon's pressure policy uses ordered effective tier settings, not an individually-valid patch that makes the merged policy unsafe
// Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3919
// Catches: accepting a partial tier edit whose merged thresholds or cadences overlap or reverse
it('validates pressure tier relationships after merging a partial patch with effective settings', () => {
  const base = settings({ pressureTier80UsedPercent: 70, pressureTier90UsedPercent: 85, pressureTier95UsedPercent: 96 });
  expect(() => VmStorageMaintenanceSettings.validatePatch({ pressureTier90UsedPercent: 69 }, base)).toThrow(/tiers must be ordered/i);
  expect(VmStorageMaintenanceSettings.validatePatch({ pressureTier90UsedPercent: 90 }, base)).toEqual({ pressureTier90UsedPercent: 90 });
});

// Story: Jonathon receives pressure escalation only from distinct fresh observations, while unknown observations clear recovery progress without inventing healthy disk state
// Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3919
// Catches: duplicate/stale samples recovering a tier, or an unknown sample completing a recovery sequence
it('requires distinct fresh observations and resets recovery progress on unknown samples', () => {
  const policy = new VmStoragePressurePolicy();
  const configured = settings();
  const observed = (freeGb: number, observedAtMs: number): VmStoragePressureDiskReading => ({ status: 'measured', totalBytes: 100 * GiB, freeBytes: freeGb * GiB, observedAtMs });

  expect(policy.observe(observed(2, 1_000), configured, 1_000).tier).toBe('tier95');
  expect(policy.observe(observed(21, 2_000), configured, 2_000).tier).toBe('tier95');
  expect(policy.observe({ status: 'unknown', totalBytes: null, freeBytes: null, observedAtMs: 3_000 }, configured, 3_000)).toMatchObject({ status: 'unknown', tier: 'tier95' });
  expect(policy.observe(observed(21, 2_000), configured, 4_000)).toMatchObject({ status: 'unknown', tier: 'tier95' });
  expect(policy.observe(observed(21, 5_000), configured, 5_000).tier).toBe('tier95');
  expect(policy.observe(observed(21, 6_000), configured, 6_000).tier).toBe('normal');
});

// Story: Jonathon can disable and re-enable maintenance without an old pressure sample or pass being admitted into the new scheduler generation
// Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3919
// Catches: a deferred sample from before disable running or renaming state after re-enable
it('discards deferred work from a stale disable/re-enable generation', async() => {
  let current = settings();
  let listener!: (value: VmStorageMaintenanceSettings) => void;
  const pressure = deferred<VmStoragePressureDiskReading>();
  const runner = { runPass: vi.fn(async() => result) };
  const scheduler = new VmStorageRetentionScheduler(runner, {
    read: vi.fn(async() => current),
    onChange: vi.fn(callback => { listener = callback; return vi.fn(); }),
  }, logger, 0, 60_000, new FakeTimers(), 0, 1, () => 1_000, { read: () => pressure.promise });

  await scheduler.start();
  const scheduled = scheduler.runScheduled();
  current = settings({ maintenanceEnabled: false }); listener(current);
  current = settings({ maintenanceEnabled: true }); listener(current);
  pressure.resolve({ status: 'measured', totalBytes: 100 * GiB, freeBytes: GiB, observedAtMs: 1_000 });
  await expect(scheduled).resolves.toBeUndefined();
  expect(runner.runPass).not.toHaveBeenCalled();
  await scheduler.stop();
});

// Story: Jonathon's scheduler serializes concurrent scheduled and manual admissions so storage mutation passes never overlap
// Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3919
// Catches: two callers both passing an in-flight check before either claims the shared pass slot
it('claims one admission before awaited work and serializes concurrent callers', async() => {
  const first = deferred<typeof result>();
  const entered = deferred<void>();
  let active = 0; let maximum = 0; let calls = 0;
  const runner = { runPass: vi.fn(async() => {
    active += 1; maximum = Math.max(maximum, active); calls += 1; entered.resolve();
    const value = calls === 1 ? await first.promise : result;
    active -= 1; return value;
  }) };
  const enabled = settings();
  const scheduler = new VmStorageRetentionScheduler(runner, { read: async() => enabled, onChange: () => vi.fn() }, logger, 0, 60_000, new FakeTimers(), 0, 1, () => 1_000);
  await scheduler.start();

  const scheduled = scheduler.runScheduled();
  const manual = scheduler.runNow({ dryRun: false });
  await entered.promise;
  expect(runner.runPass).toHaveBeenCalledTimes(1);
  first.resolve(result);
  await Promise.all([scheduled, manual]);
  expect(maximum).toBe(1);
  expect(runner.runPass).toHaveBeenCalledTimes(2);
  await scheduler.stop();
});

// Story: Jonathon's scheduler retries failed startup reads and passes with bounded backoff instead of spinning or silently stopping forever
// Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3919
// Catches: immediate retry loops, unbounded delay, or no retry after a transient failure
it('backs off startup reads and failed passes on the single scheduler timer', async() => {
  let now = 0; let reads = 0; let passes = 0;
  const passEntered = deferred<void>();
  const timers = new FakeTimers();
  const enabled = settings();
  const scheduler = new VmStorageRetentionScheduler({ runPass: vi.fn(async() => { passes += 1; passEntered.resolve(); throw new Error('synthetic pass failure'); }) }, {
    read: vi.fn(async() => { reads += 1; if (reads === 1) throw new Error('synthetic settings failure'); return enabled; }),
    onChange: () => vi.fn(),
  }, logger, 0, 60_000, timers, 0, 1, () => now);

  await scheduler.start();
  const startupRetry = timers.take();
  expect(startupRetry.milliseconds).toBe(5_000);
  const passRetryArmed = timers.waitForNextArm();
  now += startupRetry.milliseconds; startupRetry.callback();
  await passEntered.promise;
  await passRetryArmed;
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(passes).toBe(1);
  const passRetry = timers.take();
  expect(passRetry.milliseconds).toBe(5_000);
  expect(passRetry.milliseconds).toBeLessThanOrEqual(5 * 60_000);
  await scheduler.stop();
});

// Story: Jonathon's storage sweep keeps exactly one owner timer: a pass in flight is never doubled by a second wake, and the pass hands the timer on when it ends
// Asked: 2026-12-15 · Source: hourly storage sweep S7 / epic CI run 49541717111
// Catches: a settings change mid-pass arming a redundant timer, or a pass made stale by that change ending with no timer armed at all
it('never arms a second timer while a pass is in flight and re-arms once after a stale pass ends', async() => {
  const timers = new FakeTimers();
  const release = deferred<typeof result>();
  const entered = deferred<void>();
  let current = settings();
  let listener!: (value: VmStorageMaintenanceSettings) => void;
  const runner = { runPass: vi.fn(async() => { entered.resolve(); return release.promise; }) };
  const scheduler = new VmStorageRetentionScheduler(runner, {
    read: vi.fn(async() => current),
    onChange: vi.fn(callback => { listener = callback; return vi.fn(); }),
  }, logger, 0, 60_000, timers, 0, 1, () => 1_000);
  const armed = () => timers.pending.filter(timer => !timer.cancelled).length;

  await scheduler.start();
  timers.take();
  const scheduled = scheduler.runScheduled();
  await entered.promise;
  expect(armed()).toBe(0);

  current = settings({ pressureCooldownMinutes: 2 }); listener(current);
  expect(armed()).toBe(0);

  release.resolve(result);
  await scheduled;
  expect(armed()).toBe(1);
  await scheduler.stop();
  expect(armed()).toBe(0);
});

// Story: Jonathon's maintenance master switch fails closed for real mutations, while an explicit dry-run remains available for safe reporting
// Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3919
// Catches: disabled or unreadable master state allowing mutation, or disabled state unnecessarily blocking a dry-run
it('denies real work when the master is off, permits dry-run, and fails closed when the guard cannot re-read it', async() => {
  let current = settings({ maintenanceEnabled: false });
  let guardReadFails = false;
  const runner = { runPass: vi.fn(async(_settings, request) => {
    if (!request.dryRun) await request.mutationGuard.assertAllowed();
    else if (guardReadFails) await request.mutationGuard.assertAllowed();
    return { ...result, dryRun: request.dryRun };
  }) };
  const scheduler = new VmStorageRetentionScheduler(runner, {
    read: vi.fn(async() => { if (guardReadFails) throw new Error('synthetic unreadable master'); return current; }),
    onChange: () => vi.fn(),
  }, logger, 0, 60_000, new FakeTimers(), 0, 1, () => 0);
  await scheduler.start();

  await expect(scheduler.runNow({ dryRun: false })).rejects.toBeInstanceOf(VmStorageMaintenanceDisabledError);
  await expect(scheduler.runNow({ dryRun: true })).resolves.toMatchObject({ dryRun: true });
  current = settings({ maintenanceEnabled: true });
  guardReadFails = true;
  await expect(scheduler.runNow({ dryRun: false })).rejects.toThrow('synthetic unreadable master');
  await scheduler.stop();
});

// Story: Jonathon's VM disk at 80/90/95% makes the one existing maintenance timer run sooner, measured from the real VM data disk
// Asked: 2026-12-15 · Source: hourly storage sweep acceptance S7 / epic #3893
// Catches: production scheduler built without a disk source (tiers never escalate), or an unreadable disk inventing a healthy reading
describe('measured VM data-disk pressure drives the single maintenance timer', () => {
  const dfOutput = (usedKiB: number, availableKiB: number) => [
    'Filesystem     1024-blocks      Used Available Capacity Mounted on',
    `/dev/vdb ${ usedKiB + availableKiB } ${ usedKiB } ${ availableKiB } ${ Math.round(usedKiB / (usedKiB + availableKiB) * 100) }% /mnt/data`,
  ].join('\n');
  const KiBPerGiB = 1024 * 1024;

  it('reads the data disk through the guest and reports unknown when df fails or is malformed', async() => {
    const run = vi.fn(async() => dfOutput(96 * KiBPerGiB, 4 * KiBPerGiB));
    const source = new GuestDataDiskPressureSource({ run }, () => 7_000);
    await expect(source.read()).resolves.toEqual({ status: 'measured', totalBytes: 100 * GiB, freeBytes: 4 * GiB, observedAtMs: 7_000 });
    expect(run).toHaveBeenCalledWith(['df', '-P', '-k', '/mnt/data'], expect.objectContaining({ timeoutMs: expect.any(Number) }));

    run.mockRejectedValueOnce(new Error('synthetic guest unavailable'));
    await expect(source.read()).resolves.toMatchObject({ status: 'unknown', totalBytes: null, freeBytes: null });
    run.mockResolvedValueOnce('not df output');
    await expect(source.read()).resolves.toMatchObject({ status: 'unknown', totalBytes: null, freeBytes: null });
  });

  const nextArmAfterOnePass = async(usedKiB: number, availableKiB: number) => {
    const timers = new FakeTimers();
    const runner = { runPass: vi.fn(async(_settings: VmStorageMaintenanceSettings, _request: VmStorageRetentionPassRequest) => result) };
    const configured = settings({ pressureSampleIntervalSeconds: 59 * 60 });
    const source = new GuestDataDiskPressureSource({ run: async() => dfOutput(usedKiB, availableKiB) }, () => 1_000);
    const scheduler = new VmStorageRetentionScheduler(runner, { read: async() => configured, onChange: () => vi.fn() },
      logger, 0, 60 * 60_000, timers, 0, 1, () => 1_000, source);
    await scheduler.start();
    timers.take();
    await scheduler.runScheduled();
    const live = timers.pending.filter(timer => !timer.cancelled);
    await scheduler.stop();
    return { live, runner };
  };

  it('escalates the existing timer to the 95% tier cadence and hands the tier to the pass', async() => {
    const { live, runner } = await nextArmAfterOnePass(96 * KiBPerGiB, 4 * KiBPerGiB);
    expect(runner.runPass).toHaveBeenCalledTimes(1);
    expect(runner.runPass.mock.calls[0][1].pressure).toMatchObject({ status: 'measured', tier: 'tier95' });
    expect(live).toHaveLength(1);
    expect(live[0].milliseconds).toBe(15 * 60_000);
  });

  it('keeps the hourly cadence when the data disk is healthy', async() => {
    const { live, runner } = await nextArmAfterOnePass(40 * KiBPerGiB, 60 * KiBPerGiB);
    expect(runner.runPass.mock.calls[0][1].pressure).toMatchObject({ status: 'measured', tier: 'normal' });
    expect(live).toHaveLength(1);
    expect(live[0].milliseconds).toBeGreaterThanOrEqual(59 * 60_000);
  });
});

// Story: Jonathon turned a cleanup task off; a flaky settings read must never quietly turn it back on with defaults
// Asked: 2026-12-15 · Source: hourly storage sweep S7 review item (b) / epic #3893
// Catches: an unreadable non-master setting falling back to its default (enabled) and letting a real pass delete
it('fails closed when any storage setting cannot be read, so no real pass runs on guessed values', async() => {
  // risk: irreversible deletion
  const stored = new Map<string, unknown>([['storage.maintenance.enabled', true], ['storage.dockerPrune.enabled', false]]);
  let failing: string | undefined = 'storage.dockerPrune.enabled';
  const store = new VmStorageMaintenanceSettingsStore({
    get: async(property, fallback) => {
      if (property === failing) throw new Error('synthetic settings outage');
      return stored.has(property) ? stored.get(property) : fallback;
    },
    set: async() => undefined,
  });
  await expect(store.read()).rejects.toBeInstanceOf(VmStorageMaintenanceSettingReadError);

  const runner = { runPass: vi.fn(async() => result) };
  const scheduler = new VmStorageRetentionScheduler(runner, store, logger, 0, 60_000, new FakeTimers(), 0, 1, () => 1_000);
  await scheduler.start();
  await expect(scheduler.runNow({ dryRun: false })).rejects.toBeInstanceOf(VmStorageMaintenanceSettingReadError);
  await scheduler.runScheduled();
  expect(runner.runPass).not.toHaveBeenCalled();

  failing = undefined;
  expect((await store.read()).values.dockerPruneEnabled).toBe(false);
  await scheduler.stop();
});
