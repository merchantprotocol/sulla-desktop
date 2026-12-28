// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story specs for the "VM disk cleanup actually frees space" epic (#4047).
// Every test below drives the real class through its public entry point with synthetic data.

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerPruneLowDiskCheck } from '@pkg/main/agentContainerPrune/AgentContainerPruneLowDiskCheck';
import { AgentContainerPruneScheduler, type PruneSchedulerTimers } from '@pkg/main/agentContainerPrune/AgentContainerPruneScheduler';
import { GuestDockerImageRetentionOwner } from '@pkg/main/storageRetentionAdapters/GuestDockerImageRetentionOwner';
import { DockerImageRetentionTask } from '@pkg/main/vmStorageRetention/DockerImageRetentionTask';
import { ManagedImageGenerationPolicy } from '@pkg/main/vmStorageRetention/ManagedImageGenerationPolicy';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import type { VmStoragePressureDiskReading } from '@pkg/main/vmStorageRetention/VmStoragePressurePolicy';
import { VmStorageRetentionRunner, type VmStorageRetentionPassRequest } from '@pkg/main/vmStorageRetention/VmStorageRetentionRunner';
import { VmStorageRetentionScheduler, type VmStorageRetentionTimers } from '@pkg/main/vmStorageRetention/VmStorageRetentionScheduler';
import { VmStorageRetentionStateStore } from '@pkg/main/vmStorageRetention/VmStorageRetentionStateStore';

const GiB = 1024 ** 3;
const passResult = { startedAt: '', finishedAt: '', trigger: 'scheduled' as const, dryRun: false, totalBytesFreed: 0, tasks: [] };
const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

class ArmedTimers implements VmStorageRetentionTimers {
  pending: Array<{ callback: () => void; milliseconds: number; cancelled: boolean }> = [];
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout> {
    const timer = { callback, milliseconds, cancelled: false };
    this.pending.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }
  clearTimeout(timer: ReturnType<typeof setTimeout>): void { (timer as unknown as { cancelled: boolean }).cancelled = true; }
  setInterval(): ReturnType<typeof setInterval> { throw new Error('scheduler must use one timeout'); }
  clearInterval(): void { throw new Error('scheduler must use one timeout'); }
}

describe('S1 · low disk runs heavy cleanup inside the startup grace', () => {
  const GRACE_MS = 30 * 60_000;
  const settings = () => VmStorageMaintenanceSettings.fromStored({
    pressureSampleIntervalSeconds: 1,
    pressureCooldownMinutes: 1,
    pressureHysteresisGb: 1,
    pressureRecoverySamples: 2,
  });
  const diskAt = (freeGiB: number, observedAtMs: number): VmStoragePressureDiskReading => (
    { status: 'measured', totalBytes: 100 * GiB, freeBytes: freeGiB * GiB, observedAtMs }
  );
  const build = (freeGiB: () => number, clock: { now: number }) => {
    const runPass = vi.fn(async(_settings: VmStorageMaintenanceSettings, _request: VmStorageRetentionPassRequest) => passResult);
    const configured = settings();
    const scheduler = new VmStorageRetentionScheduler(
      { runPass },
      { read: async() => configured, onChange: () => vi.fn() },
      logger(), 0, 60 * 60_000, new ArmedTimers(), GRACE_MS, 1, () => clock.now,
      { read: async() => diskAt(freeGiB(), clock.now) },
    );
    return { scheduler, runPass };
  };

  // Story: Jonathon's disk-full VM gets image/build-cache/container cleanup immediately, not after the 30-minute startup grace
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S1
  // Catches: a scheduled pass on a low disk (free <= 10 GiB) still running light-only inside the startup grace
  it.each([4, 10])('runs heavy steps inside the startup grace when the disk has %i GiB free', async freeGiB => {
    const clock = { now: 1_000 };
    const { scheduler, runPass } = build(() => freeGiB, clock);
    await scheduler.start();
    await scheduler.runScheduled();
    await scheduler.stop();

    expect(runPass).toHaveBeenCalledTimes(1);
    expect(runPass.mock.calls[0][1].lightOnly).toBe(false);
  });

  // Story: On a healthy disk the startup grace still keeps heavy cleanup from running at boot
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S1
  // Catches: the low-disk override leaking onto healthy disks and running heavy steps during boot churn
  it('keeps the startup grace (light steps only) when the disk is healthy', async() => {
    const clock = { now: 1_000 };
    const { scheduler, runPass } = build(() => 60, clock);
    await scheduler.start();
    await scheduler.runScheduled();
    await scheduler.stop();

    expect(runPass).toHaveBeenCalledTimes(1);
    expect(runPass.mock.calls[0][1].lightOnly).toBe(true);
  });

  // Story: Heavy cleanup owed from a light-only startup pass runs as soon as the disk turns low, not a full pressure interval later
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S1
  // Catches: the owed heavy pass waiting out the tier interval after the disk fills up during the grace
  it('runs the owed heavy pass at the next pressure sample once the disk turns low', async() => {
    const clock = { now: 1_000 };
    let free = 60;
    const { scheduler, runPass } = build(() => free, clock);
    await scheduler.start();
    await scheduler.runScheduled();
    expect(runPass.mock.calls[0][1].lightOnly).toBe(true);

    clock.now += 2 * 60_000;
    await scheduler.runScheduled();
    expect(runPass).toHaveBeenCalledTimes(1); // still healthy: nothing owed yet runs early

    free = 4;
    clock.now += 2 * 60_000;
    await scheduler.runScheduled();
    expect(runPass).toHaveBeenCalledTimes(2);
    expect(runPass.mock.calls[1][1].lightOnly).toBe(false);
    await scheduler.stop();
  });
});

describe('S3 · one pass logs exactly one line with bytes and the reason per step', () => {
  const run = (status: 'completed' | 'blocked' | 'failed', bytesFreed: number, notes: string[]) => vi.fn(async() => ({ status, bytesFreed, notes }));
  const schedule = () => ({ enabled: true, intervalMs: 1 });

  // Story: Jonathon reads one log line per cleanup pass that says how many bytes each step freed and why a step was skipped or blocked
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S3
  // Catches: a pass logging several lines, or a skipped/blocked step with no reason, or bytes missing
  it('logs a single summary line with bytes and the reason for each skip/block', async() => {
    const log = logger();
    const state = new VmStorageRetentionStateStore('/unused/state.json');
    vi.spyOn(state, 'read').mockResolvedValue({ version: 1, taskLastRunAt: { 'quiet-step': 1_000_000_000_000 }, lastRun: null });
    vi.spyOn(state, 'write').mockResolvedValue();
    const runner = new VmStorageRetentionRunner([
      { name: 'light-step', weight: 'light', schedule, run: run('completed', 7, ['freed-logs']) },
      { name: 'docker-images', weight: 'heavy', schedule, run: run('blocked', 0, ['docker-image-inventory-incomplete', 'docker-image-pin-inventory-incomplete', 'third-note-hidden']) },
      { name: 'heavy-step', weight: 'heavy', schedule, run: run('completed', 99, []) },
      { name: 'quiet-step', weight: 'light', schedule: () => ({ enabled: true, intervalMs: 10 ** 15 }), run: run('completed', 5, []) },
    ] as never, state, log, () => 1_000_000_000_000);

    const result = await runner.runPass(VmStorageMaintenanceSettings.defaults(), { trigger: 'scheduled', dryRun: false, lightOnly: true });

    expect(result.tasks.map(task => task.name)).toContain('docker-images');
    expect(log.info).toHaveBeenCalledTimes(1);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    const line = String(log.info.mock.calls[0][0]);
    expect(line).not.toContain('\n');
    expect(line).toContain('light-step=completed:7B[freed-logs]');
    expect(line).toContain('heavy-step=skipped:0B[deferred-startup]');
    expect(line).toContain('docker-images=skipped:0B[deferred-startup]');
    expect(line).not.toContain('quiet-step');
  });

  // Story: A blocked step names the concrete blocker on the single pass line so Jonathon can see why nothing was freed
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S3
  // Catches: a blocked/failed step logged as just "blocked" with no blocker named
  it('names the first two notes of a blocked step', async() => {
    const log = logger();
    const state = new VmStorageRetentionStateStore('/unused/state.json');
    vi.spyOn(state, 'read').mockResolvedValue({ version: 1, taskLastRunAt: {}, lastRun: null });
    vi.spyOn(state, 'write').mockResolvedValue();
    const runner = new VmStorageRetentionRunner([
      { name: 'docker-images', weight: 'heavy', schedule, run: run('blocked', 0, ['docker-image-inventory-incomplete', 'docker-image-pin-inventory-incomplete', 'third-note-hidden']) },
    ] as never, state, log, () => 1_000_000_000_000);

    await runner.runPass(VmStorageMaintenanceSettings.defaults(), { trigger: 'scheduled', dryRun: false });

    expect(log.info).toHaveBeenCalledTimes(1);
    const line = String(log.info.mock.calls[0][0]);
    expect(line).toContain('docker-images=blocked:0B[docker-image-inventory-incomplete,docker-image-pin-inventory-incomplete]');
    expect(line).not.toContain('third-note-hidden');
  });
});

describe('S2 · a broken `docker system df` does not block image cleanup', () => {
  const NEWEST_PIN_TAG = 'ghcr.io/merchantprotocol/sulla-agent:current';
  const repo = 'ghcr.io/merchantprotocol/sulla-agent';
  const hex = (char: string) => char.repeat(64);
  const IMAGES = [
    { id: hex('1'), tag: `${ repo }:current`, created: '2026-12-10T04:00:00Z' },
    { id: hex('2'), tag: `${ repo }:previous`, created: '2026-12-10T03:00:00Z' },
    { id: hex('3'), tag: `${ repo }:in-use`, created: '2026-12-10T02:00:00Z' },
    { id: hex('4'), tag: `${ repo }:old`, created: '2026-12-10T01:00:00Z' },
  ];

  const fakeDocker = () => {
    const images = new Map(IMAGES.map(image => [image.id, image]));
    const commands: string[][] = [];
    const dispatch = (args: string[]): string => {
      commands.push(args);
      const [area, verb] = args;
      if (area === 'system' && verb === 'df') throw new Error('Error response from daemon: failed to get usage: snapshot record missing');
      if (area === 'image' && verb === 'ls') return [...images.keys()].map(id => `sha256:${ id }`).join('\n') + '\n';
      if (area === 'container' && verb === 'ls') return `sha256:${ hex('e') }\n`;
      if (area === 'image' && verb === 'inspect') {
        const image = images.get(args[args.length - 1].replace(/^sha256:/, ''));
        if (!image) throw new Error('No such image');
        return JSON.stringify({ Id: `sha256:${ image.id }`, RepoDigests: [], RepoTags: [image.tag], Created: image.created });
      }
      if (area === 'container' && verb === 'inspect') {
        return JSON.stringify({ Id: `sha256:${ hex('e') }`, Image: `sha256:${ hex('3') }`, Config: { Image: `${ repo }:in-use` }, State: { Status: 'exited' } });
      }
      if (area === 'image' && verb === 'rm') {
        if (args.includes('--force') || args.includes('-f')) throw new Error('force removal forbidden');
        const reference = args[args.length - 1];
        const image = [...images.values()].find(candidate => candidate.tag === reference);
        if (image?.id === hex('3')) throw new Error('conflict: image is being used by a stopped container');
        if (image) images.delete(image.id);
        return '';
      }
      throw new Error(`unexpected docker argv: ${ args.join(' ') }`);
    };
    const guest = {
      execCommand: async(_options: unknown, command: string, ...args: string[]) => {
        expect(command).toBe('docker');
        return dispatch(args);
      },
    };
    const taskGuest = { run: async(argv: string[]) => dispatch(argv.slice(1)) };
    return { guest, taskGuest, commands };
  };

  const buildTask = () => {
    const docker = fakeDocker();
    const owner = new GuestDockerImageRetentionOwner(
      docker.guest as never,
      { read: () => ({ complete: true, references: [NEWEST_PIN_TAG], managedRepositories: [repo], imageIds: [] }) },
      () => Date.parse('2026-12-11T00:00:00Z'),
    );
    const policy = new ManagedImageGenerationPolicy({ repositoryOf: reference => reference.replace(/(@sha256:.*|:[^/:]+)$/, '') });
    const noDigestWork = { inspect: async() => ({}), plan: async() => undefined };
    const task = new DockerImageRetentionTask(owner, noDigestWork as never, policy, docker.taskGuest, () => Date.parse('2026-12-11T00:00:00Z'));
    return { task, docker };
  };
  const context = (dryRun: boolean) => ({ dryRun, settings: VmStorageMaintenanceSettings.defaults(), freedSoFarBytes: 0, manual: false });

  // Story: A damaged docker image store (system df fails) still lets old Sulla image generations be cleaned; in-use images are never removed and nothing is force-removed
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S2
  // Catches: the docker-images step blocking on `docker system df`, removing an in-use image, or using --force
  it('removes only the old unpinned unused generation when docker system df fails', async() => {
    const { task, docker } = buildTask();

    const receipt = await task.run(context(false));

    expect(receipt.status).toBe('completed');
    expect(receipt.notes[0]).toMatch(/^docker-system-df-failed:/);
    const removals = docker.commands.filter(args => args[0] === 'image' && args[1] === 'rm');
    expect(removals).toEqual([['image', 'rm', '--no-prune', `${ repo }:old`]]);
    expect(docker.commands.some(args => args.includes('--force') || args.includes('-f'))).toBe(false);
  });

  // Story: A dry run with a broken `docker system df` still plans the same removal and reports the reason
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S2
  // Catches: the dry-run estimate failing or going blind when sizes are unavailable
  it('plans the same removal in a dry run and removes nothing', async() => {
    const { task, docker } = buildTask();

    const receipt = await task.run(context(true));

    expect(receipt.status).toBe('dry-run');
    expect(receipt.notes).toContain(`would-remove:${ repo }:old`);
    expect(docker.commands.some(args => args[0] === 'image' && args[1] === 'rm')).toBe(false);
  });
});

describe('S4 · low disk stops wake admission from starving the agent-container prune', () => {
  const lowReading = { low: true, freeBytes: 4 * GiB, triggerFreeBytes: 10 * GiB };
  const healthyReading = { low: false, freeBytes: 60 * GiB, triggerFreeBytes: 10 * GiB };

  const build = (reasons: string[], disk: 'low' | 'healthy' | 'unreadable') => {
    const pruner = { runScheduledPass: vi.fn(async() => ({}) as never) };
    const delays: number[] = [];
    const timers: PruneSchedulerTimers = {
      setTimeout: (_callback, milliseconds) => { delays.push(milliseconds); return {} as ReturnType<typeof setTimeout> },
      clearTimeout: () => undefined,
      setInterval: () => ({}) as ReturnType<typeof setInterval>,
      clearInterval: () => undefined,
    };
    const check = { read: vi.fn(async() => {
      if (disk === 'unreadable') throw new Error('df failed');
      return disk === 'low' ? lowReading : healthyReading;
    }) };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger(), 300_000, 5_000, timers, () => ({ defer: true, reasons }), { check });
    return { scheduler, pruner, delays };
  };
  const tick = async(scheduler: AgentContainerPruneScheduler, times: number) => { for (let i = 0; i < times; i++) await scheduler.runNow() };

  // Story: Under low disk, backlog or launch-active wake admission never delays removal of stopped agent containers
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S4
  // Catches: a full disk waiting on a busy wake backlog while stopped containers hold the space
  it.each([['backlog'], ['launch-active'], ['backlog', 'launch-active']])('runs the prune immediately under low disk when wake admission says %s', async(...reasons) => {
    const { scheduler, pruner } = build(reasons, 'low');
    await tick(scheduler, 1);
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
  });

  // Story: Under low disk, wake-protection defers the prune a bounded number of times, then it runs
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S4
  // Catches: wake-protection deferring the prune forever on a full disk, or not catching up quickly
  it('defers for wake-protection at most 3 times under low disk with a 60 s catch-up, then runs', async() => {
    const { scheduler, pruner, delays } = build(['wake-protection'], 'low');
    scheduler.start();
    await tick(scheduler, 3);
    expect(pruner.runScheduledPass).not.toHaveBeenCalled();
    expect(delays.filter(delay => delay === 60_000)).toHaveLength(3);

    await tick(scheduler, 1);
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  // Story: Power-state deferrals are respected even on a full disk
  // Asked: 2026-12-15 · Source: wake-never-bursts C2'/C4' agent-container rules, restated in epic brief (#4047) S4
  // Catches: the low-disk override running a prune while the machine is on battery/sleeping
  it('still defers every time when the reason is power, even under low disk', async() => {
    const { scheduler, pruner } = build(['power'], 'low');
    await tick(scheduler, 6);
    expect(pruner.runScheduledPass).not.toHaveBeenCalled();
  });

  // Story: On a healthy disk wake admission defers the prune exactly as before
  // Asked: 2026-12-15 · Source: wake-never-bursts C2'/C4' agent-container rules, restated in epic brief (#4047) S4
  // Catches: the low-disk override weakening wake protection when there is plenty of free space
  it.each([['wake-protection'], ['backlog'], ['launch-active']])('keeps deferring on a healthy disk for %s', async(...reasons) => {
    const { scheduler, pruner } = build(reasons, 'healthy');
    await tick(scheduler, 6);
    expect(pruner.runScheduledPass).not.toHaveBeenCalled();
  });

  // Story: If free space cannot be read, wake admission still wins (fail closed)
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S4
  // Catches: an unreadable disk being treated as low and bypassing wake admission
  it('keeps the deferral when the disk reading fails', async() => {
    const { scheduler, pruner } = build(['backlog'], 'unreadable');
    await tick(scheduler, 3);
    expect(pruner.runScheduledPass).not.toHaveBeenCalled();
  });

  // risk: disk full — crossing below the configured trigger starts the existing pruner immediately, once per low-space episode.
  it('runs one immediate pressure pass at the free-space threshold and rearms after recovery', async() => {
    const readings = [lowReading, lowReading, healthyReading, lowReading];
    const pruner = { runScheduledPass: vi.fn(async() => ({}) as never) };
    const check = { read: vi.fn(async() => readings.shift() ?? healthyReading) };
    const timers: PruneSchedulerTimers = {
      setTimeout: () => ({} as ReturnType<typeof setTimeout>),
      clearTimeout: () => undefined,
      setInterval: () => ({} as ReturnType<typeof setInterval>),
      clearInterval: () => undefined,
    };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger(), 300_000, 5_000, timers, () => ({ defer: false, reasons: [] }), { check });

    scheduler.start();
    await scheduler.checkForLowDisk();
    await scheduler.checkForLowDisk();
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
    await scheduler.checkForLowDisk();
    await scheduler.checkForLowDisk();
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(2);
    await scheduler.stop();
  });

  // risk: irreversible side effect — L1: a scheduler stopped while a low-disk check waits on the in-flight pass starts no new pass
  it('starts no pressure pass after stop() lands while the low-disk check awaits the in-flight pass', async() => {
    let finishPass!: () => void;
    const firstPass = new Promise<never>(resolve => { finishPass = () => resolve({} as never) });
    const pruner = { runScheduledPass: vi.fn().mockReturnValueOnce(firstPass).mockResolvedValue({} as never) };
    const timers: PruneSchedulerTimers = {
      setTimeout: () => ({} as ReturnType<typeof setTimeout>),
      clearTimeout: () => undefined,
      setInterval: () => ({} as ReturnType<typeof setInterval>),
      clearInterval: () => undefined,
    };
    const check = { read: vi.fn(async() => lowReading) };
    const scheduler = new AgentContainerPruneScheduler(pruner, logger(), 300_000, 5_000, timers, () => ({ defer: false, reasons: [] }), { check });
    scheduler.start();
    const healthyPass = scheduler.runNow();
    await vi.waitFor(() => expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1));

    const lowDisk = scheduler.checkForLowDisk();
    await vi.waitFor(() => expect(check.read).toHaveBeenCalled());
    // Let the check read the disk and park on the in-flight pass before stop() lands.
    await new Promise(resolve => setImmediate(resolve));
    const stopped = scheduler.stop();
    finishPass();
    await Promise.all([healthyPass, lowDisk, stopped]);

    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
  });

  describe('AgentContainerPruneLowDiskCheck', () => {
    const usage = (freeGiB: number | null) => ({
      read: async() => ({
        vmData: freeGiB === null ? { ok: false as const, error: 'df failed' } : { ok: true as const, reading: { usedPercent: 50, totalBytes: 100 * GiB, freeBytes: freeGiB * GiB } },
        dockerRoot: { ok: false as const, error: 'unavailable' },
        macData: { ok: false as const, error: 'unavailable' },
      }),
    });
    const settingsWith = (trigger: number) => async() => ({ read: async() => ({ enabled: true, retentionMs: 1, lifecycle: { lowDiskTriggerFreeBytes: trigger } }) }) as never;

    // Story: "Low disk" for the prune means free space at or under the user's low-disk trigger (default 10 GiB)
    // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S1/S4
    // Catches: the scheduler judging low disk against a different threshold than the user configured
    it.each([
      { name: 'under the trigger', free: 9, trigger: 10, low: true },
      { name: 'exactly at the trigger', free: 10, trigger: 10, low: true },
      { name: 'above the trigger', free: 30, trigger: 10, low: false },
      { name: 'above a smaller configured trigger', free: 9, trigger: 5, low: false },
    ])('reads $name as low=$low', async({ free, trigger, low }) => {
      const check = new AgentContainerPruneLowDiskCheck(usage(free) as never, settingsWith(trigger * GiB));
      await expect(check.read()).resolves.toMatchObject({ low });
    });

    // Story: Unreadable settings fall back to the 10 GiB default; unreadable disk is never reported as low
    // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S4
    // Catches: a settings or df failure flipping the low-disk answer
    it('falls back to the default trigger and never calls an unreadable disk low', async() => {
      const brokenSettings = async() => { throw new Error('settings unavailable') };
      await expect(new AgentContainerPruneLowDiskCheck(usage(9) as never, brokenSettings as never).read()).resolves.toMatchObject({ low: true });
      await expect(new AgentContainerPruneLowDiskCheck(usage(null) as never, settingsWith(10 * GiB)).read()).resolves.toMatchObject({ low: false });
    });
  });
});
