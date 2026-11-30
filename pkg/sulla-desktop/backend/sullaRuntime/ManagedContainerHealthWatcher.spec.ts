// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContainerHealPlanner, STATEFUL_GRACE_MS, UserStoppedContainers } from '../sullaContainerHealth';
import { reconcileComposeService } from '../sullaServiceReconcile';
import { ManagedContainerHealthWatcher } from './ManagedContainerHealthWatcher';

class Cancelled extends Error {}

describe('ManagedContainerHealthWatcher', () => {
  let execCommand: ReturnType<typeof vi.fn>;
  let repairHostRelay: ReturnType<typeof vi.fn>;
  let userStopped: UserStoppedContainers;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    repairHostRelay = vi.fn(async() => undefined);
    userStopped = new UserStoppedContainers();
    execCommand = vi.fn(async(_options: unknown, ...command: string[]) => {
      if (command[1] === 'ps') return 'sulla_redis\tsulla\tredis\nunrelated\tother\tx\n';
      if (command[1] === 'inspect') return `running healthy ${ new Date().toISOString() }`;

      return '';
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function watcher(planner = new ContainerHealPlanner()) {
    return new ManagedContainerHealthWatcher({ execCommand } as any, userStopped, repairHostRelay, error => error instanceof Cancelled, planner);
  }

  it('first sweeps after 45 seconds and reports desired containers that are not running', async() => {
    const onMissing = vi.fn();

    watcher().watch(() => undefined, ['docker', 'compose'], [
      { service: 'redis', container: 'sulla_redis' }, { service: 'tools', container: 'sulla_tools' },
    ], onMissing);
    await vi.advanceTimersByTimeAsync(44_000);
    expect(execCommand).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onMissing).toHaveBeenCalledWith([{ service: 'tools', container: 'sulla_tools' }]);
    // only the managed container is inspected
    expect(execCommand.mock.calls.filter(call => call[2] === 'inspect')).toHaveLength(1);
  });

  // risk: irreversible side effect — a container the person stopped must stay stopped.
  it('does not report a container the person stopped as missing', async() => {
    const onMissing = vi.fn();

    userStopped.record('stop', ['sulla_tools']);
    watcher().watch(() => undefined, ['docker', 'compose'], [{ service: 'tools', container: 'sulla_tools' }], onMissing);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(onMissing).not.toHaveBeenCalled();
  });

  it('stops ticking once the generation is cancelled', async() => {
    const assertGeneration = vi.fn(() => { throw new Cancelled() });

    watcher().watch(assertGeneration, ['docker', 'compose'], [], vi.fn());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(assertGeneration).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(assertGeneration).toHaveBeenCalledTimes(1);
  });

  it('restarts with docker, repairs the host relay via its launcher and recreates compose services', async() => {
    const health = watcher();

    await health.runHealAction({ kind: 'restart', container: 'sulla_redis' } as any, ['docker', 'compose']);
    expect(execCommand).toHaveBeenLastCalledWith({ root: true }, 'docker', 'restart', '--time', '10', 'sulla_redis');
    await health.runHealAction({ kind: 'recreate', managedBy: 'docker', container: 'relay', service: 'relay' } as any, ['docker', 'compose']);
    expect(repairHostRelay).toHaveBeenCalledOnce();
    await health.runHealAction({ kind: 'recreate', managedBy: 'compose', container: 'sulla_redis', service: 'redis' } as any, ['docker', 'compose']);
    expect(execCommand).toHaveBeenLastCalledWith({ root: true }, 'docker', 'compose', 'up', '-d', '--no-deps', '--force-recreate', 'redis');
    execCommand.mockClear();
    await health.runHealAction({ kind: 'give-up', container: 'x' } as any, ['docker', 'compose']);
    expect(execCommand).not.toHaveBeenCalled();
  });

  it('notifies Files recovery immediately after a Files restart or recreation only', async() => {
    const onFilesRestarted = vi.fn(async() => undefined);
    const health = new ManagedContainerHealthWatcher({ execCommand } as any, userStopped, repairHostRelay, error => error instanceof Cancelled, new ContainerHealPlanner(), onFilesRestarted);

    await health.runHealAction({ kind: 'restart', container: 'sulla_files', service: 'sulla_files' } as any, ['docker', 'compose']);
    await health.runHealAction({ kind: 'recreate', managedBy: 'compose', container: 'sulla_files', service: 'sulla_files' } as any, ['docker', 'compose']);
    await health.runHealAction({ kind: 'restart', container: 'sulla_redis', service: 'redis' } as any, ['docker', 'compose']);

    expect(onFilesRestarted).toHaveBeenCalledTimes(2);
  });

  // risk: data loss — a slow or unhealthy running vault must never be restarted or recreated by health supervision
  it('leaves a running unhealthy vault untouched and logs its measured health-check latency', async() => {
    const entry = { service: 'sulla_vault', container: 'sulla_vault' };
    const startedAt = new Date(Date.now() - STATEFUL_GRACE_MS - 1).toISOString();
    const healthStartedAt = new Date(Date.now() - 4_500).toISOString();
    const healthEndedAt = new Date(Date.now() - 375).toISOString();

    execCommand.mockImplementation(async(_options: unknown, ...command: string[]) => {
      if (command[1] === 'ps') return 'sulla_vault\tsulla\tsulla_vault\n';
      if (command[1] === 'inspect') return `running unhealthy ${ startedAt } ${ JSON.stringify([{ Start: healthStartedAt, End: healthEndedAt, ExitCode: 1 }]) }`;

      return '';
    });
    watcher().watch(() => undefined, ['docker', 'compose'], [entry], vi.fn());
    await vi.advanceTimersByTimeAsync(120_000);

    expect(execCommand).not.toHaveBeenCalledWith({ root: true }, 'docker', 'restart', '--time', '10', 'sulla_vault');
    expect(execCommand).not.toHaveBeenCalledWith({ root: true }, 'docker', 'compose', 'up', '-d', '--no-deps', '--force-recreate', 'sulla_vault');
    expect(vi.mocked(console.warn).mock.calls.some(([message]) =>
      String(message).includes('sulla_vault is running but health is unhealthy')
      && String(message).includes('last health check took 4125 ms')
      && String(message).includes('(slow)')
      && String(message).includes('leaving it alone'))).toBe(true);
  });

  // risk: data loss — a slow successful health check must not trigger a Vault restart
  it('warns on a slow healthy vault check and still leaves the running container alone', async() => {
    const entry = { service: 'sulla_vault', container: 'sulla_vault' };
    const startedAt = new Date(Date.now() - STATEFUL_GRACE_MS - 1).toISOString();
    const checkStartedAt = new Date(Date.now() - 3_000).toISOString();
    const checkEndedAt = new Date(Date.now() - 500).toISOString();

    execCommand.mockImplementation(async(_options: unknown, ...command: string[]) => {
      if (command[1] === 'ps') return 'sulla_vault\tsulla\tsulla_vault\n';
      if (command[1] === 'inspect') return `running healthy ${ startedAt } ${ JSON.stringify([{ Start: checkStartedAt, End: checkEndedAt, ExitCode: 0 }]) }`;

      return '';
    });
    watcher().watch(() => undefined, ['docker', 'compose'], [entry], vi.fn());
    await vi.advanceTimersByTimeAsync(45_000);

    expect(execCommand).not.toHaveBeenCalledWith({ root: true }, 'docker', 'restart', '--time', '10', 'sulla_vault');
    expect(execCommand).not.toHaveBeenCalledWith({ root: true }, 'docker', 'compose', 'up', '-d', '--no-deps', '--force-recreate', 'sulla_vault');
    expect(vi.mocked(console.warn).mock.calls.some(([message]) =>
      String(message).includes('sulla_vault is running but health is healthy (slow)')
      && String(message).includes('last health check took 2500 ms')
      && String(message).includes('leaving it alone'))).toBe(true);
  });

  // risk: availability — an exited vault must start through normal compose up, never force-recreate
  it('starts an exited vault through a non-forced compose up', async() => {
    const entry = { service: 'sulla_vault', container: 'sulla_vault' };
    const run = vi.fn(async() => undefined);
    const starts: Promise<void>[] = [];

    execCommand.mockImplementation(async(_options: unknown, ...command: string[]) => {
      if (command[1] === 'ps') return 'sulla_vault\tsulla\tsulla_vault\n';
      if (command[1] === 'inspect') return `exited unhealthy ${ new Date(Date.now() - 30_000).toISOString() }`;

      return '';
    });
    watcher().watch(() => undefined, ['docker', 'compose'], [entry], (missing) => {
      for (const service of missing) {
        starts.push(reconcileComposeService({ composeCommand: ['docker', 'compose'], service: service.service, run }));
      }
    });
    await vi.advanceTimersByTimeAsync(45_000);
    await Promise.all(starts);

    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith('docker', 'compose', 'up', '-d', '--no-deps', 'sulla_vault');
  });

  // risk: data loss — stale or accidental planner actions cannot restart or recreate the vault
  it('ignores restart and recreate actions for the vault as a final safety boundary', async() => {
    await watcher().runHealAction({ kind: 'restart', container: 'sulla_vault', service: 'sulla_vault' } as any, ['docker', 'compose']);
    await watcher().runHealAction({ kind: 'recreate', container: 'sulla_vault', service: 'sulla_vault' } as any, ['docker', 'compose']);

    expect(execCommand).not.toHaveBeenCalledWith({ root: true }, 'docker', 'restart', '--time', '10', 'sulla_vault');
    expect(execCommand).not.toHaveBeenCalledWith({ root: true }, 'docker', 'compose', 'up', '-d', '--no-deps', '--force-recreate', 'sulla_vault');
  });
});
