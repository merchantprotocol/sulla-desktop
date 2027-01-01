// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentContainerWorkspaceInfo } from '@pkg/main/agentContainerLifecycle/AgentContainerWorkspaceLocator';
import { AgentDependencyReclaimer } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimer';
import type { DependencyReclaimer, DependencyReclaimTarget } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimTypes';
import { DependencyReclaimBeforeStopHook, type ContainerWorkspaceLookupPort, type DependencyReclaimSettingsPort } from '@pkg/main/agentContainerLifecycle/ContainerBeforeStopHook';
import { ParkedContainerLifecycle } from '@pkg/agent/services/ParkedContainerLifecycle';
import type { AgentContainerLifecycle } from '@pkg/agent/services/AgentContainerLauncher';

import { DependencyReclaimWorkspaceFixture, LocalCommandRunner } from './DependencyReclaimFixture';

const HASH = 'fedcba9876543210fedcba9876543210';

/** One running container whose workspace is the fixture; `jobId` decides chat (C8) vs delegated. */
class FixtureContainers implements ContainerWorkspaceLookupPort {
  running = true;
  constructor(private readonly root: string, private readonly jobId = 'job-7') {}

  async inspect(name: string): Promise<AgentContainerWorkspaceInfo | undefined> {
    return { id: 'id-1', name, running: this.running, labels: { 'com.sulla.job-id': this.jobId }, persistenceHash: HASH, workingDir: this.root, upperDir: null };
  }

  targetFor(info: AgentContainerWorkspaceInfo): DependencyReclaimTarget | undefined {
    return { kind: 'container', containerName: info.name, workspaceRoot: this.root };
  }
}

class HookHarness {
  readonly workspace = new DependencyReclaimWorkspaceFixture();
  readonly runner = new LocalCommandRunner();
  readonly logs: string[] = [];
  readonly settings = { agentLifecycleEnabled: true, depsIdleMs: 15 * 60_000 };
  readonly log = { info: (line: string) => this.logs.push(line), warn: (line: string) => this.logs.push(line) };
  readonly reclaimer = new AgentDependencyReclaimer(this.runner, this.runner, this.log, [], undefined, 30_000, this.workspace.proc);

  constructor(readonly containers = new FixtureContainers('')) {}

  hook(reclaimer: DependencyReclaimer = this.reclaimer, budgetMs?: number, clock?: { now(): number }): DependencyReclaimBeforeStopHook {
    return new DependencyReclaimBeforeStopHook(reclaimer, this.containers, { read: async() => this.settings }, this.log, budgetMs, clock);
  }
}

let harness: HookHarness | undefined;
const setup = (jobId?: string) => {
  const h = new HookHarness();
  (h as { containers: FixtureContainers }).containers = new FixtureContainers(h.workspace.root, jobId);
  harness = h;
  return h;
};
afterEach(() => { harness?.workspace.dispose(); harness = undefined });

describe('C2 parked: deps deleted at once', () => {
  it('deletes freshly installed deps the moment the task parks, keeping the checkout and unsaved work', async() => {
    // risk: data loss — immediate reclaim must still spare uncommitted/unpushed work
    const h = setup();
    const statusBefore = h.workspace.gitStatus();

    await h.hook().beforeStop({ containerName: 'sulla-agent-job-7-0', persistenceHash: HASH, reason: 'park' });

    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.exists('app/dist')).toBe(false);
    expect(h.workspace.gitStatus()).toBe(statusBefore);
    expect(h.workspace.commitCount()).toBe(2);
    expect(h.logs.some(line => line.includes(`hash=${ HASH } on park`) && line.includes('freed='))).toBe(true);
  });

  it('keeps a background install alive and still lets the park finish', async() => {
    // risk: a park killing a running `pnpm install` mid-write
    const h = setup();
    h.workspace.runningProcess(55, ['/usr/local/bin/pnpm', 'install']);

    await expect(h.hook().beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' })).resolves.toBeUndefined();

    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
  });

  it('never fails or hangs the park when reclaim errors or stalls', async() => {
    // risk: a broken docker exec blocks the agent from parking (and its wait from ever starting)
    const h = setup();
    const failing = { reclaim: vi.fn(async() => { throw new Error('docker exec exploded') }) };
    const stalled = { reclaim: vi.fn(() => new Promise<never>(() => {})) };

    await expect(h.hook(failing).beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' })).resolves.toBeUndefined();
    const startedAt = Date.now();
    await expect(h.hook(stalled, 50).beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' })).resolves.toBeUndefined();

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(h.logs.some(line => line.includes('docker exec exploded'))).toBe(true);
    expect(h.logs.some(line => line.includes('stopping anyway'))).toBe(true);
  });

  it('hands the reclaim only what is left of its budget, so the script stops before close moves on', async() => {
    // risk: the hook gives up at 45 s, the container stops, and a still-running delete leaves half a node_modules
    const h = setup();
    let now = 1_000_000;
    const clock = { now: () => now };
    const budgets: Array<number | undefined> = [];
    const recording: DependencyReclaimer = { reclaim: vi.fn(async(_target, options) => { budgets.push(options?.budgetMs); return { bytesFreed: 0, removedPaths: [] } }) };
    const slowSettings = { read: async() => { now += 5_000; return h.settings } };
    const hook = new DependencyReclaimBeforeStopHook(recording, h.containers, slowSettings, h.log, 45_000, clock);

    await hook.beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' });

    // 45 s budget - 5 s already spent - 1 s margin.
    expect(budgets).toEqual([39_000]);
  });

  it('passes that budget down to the in-container timeout', async() => {
    // risk: the script running past the hook budget is exactly the half-delete window
    const h = setup();

    await h.hook(h.reclaimer, 12_000).beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' });

    // argv: sh -c wrapper name <timeout seconds> ...; 12 s budget - 1 s margin -> 11 s -> script gets 9 s.
    expect(Number(h.runner.execs[0].args[4])).toBeLessThanOrEqual(9);
  });

  it('does nothing when the agent lifecycle setting is off or the container already stopped', async() => {
    // risk: deleting files after the user disabled the lifecycle
    const h = setup();
    h.settings.agentLifecycleEnabled = false;
    await h.hook().beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' });
    h.settings.agentLifecycleEnabled = true;
    h.containers.running = false;
    await h.hook().beforeStop({ containerName: 'c', persistenceHash: HASH, reason: 'park' });

    expect(h.runner.execs).toEqual([]);
    expect(h.workspace.exists('app/node_modules')).toBe(true);
  });

  it('skips dependency reclaim entirely on idle, stop, and abort so those closes stay fast', async() => {
    // risk: stop latency — stop_agent_job, lifecycle abort, and idle timeout must not wait on 45 s workspace reclaim
    const reclaimer: DependencyReclaimer = { reclaim: vi.fn(async() => ({ bytesFreed: 0, removedPaths: [] })) };
    const containers: ContainerWorkspaceLookupPort = { inspect: vi.fn(async() => undefined), targetFor: vi.fn(() => undefined) };
    const settings: DependencyReclaimSettingsPort = { read: vi.fn(async() => ({ agentLifecycleEnabled: true, depsIdleMs: 15 * 60_000 })) };
    const hook = new DependencyReclaimBeforeStopHook(reclaimer, containers, settings, { info: vi.fn(), warn: vi.fn() });

    for (const reason of ['idle', 'stop', 'abort'] as const) {
      await hook.beforeStop({ containerName: 'c', persistenceHash: HASH, reason });
    }

    expect(settings.read).not.toHaveBeenCalled();
    expect(containers.inspect).not.toHaveBeenCalled();
    expect(reclaimer.reclaim).not.toHaveBeenCalled();
  });

  it('stops the container for child parks too and recreates it on wake (A2)', async() => {
    // risk: a manager waiting on children holds its deps and container for hours
    const h = setup();
    const hook = h.hook();
    // Stands in for the launcher lifecycle: close runs the before-stop hook, then stops.
    const launched = (name: string): AgentContainerLifecycle => ({
      containerName: name,
      workspacePath: h.workspace.root,
      execute: action => action(),
      close: vi.fn(async(reason?: string) => {
        await hook.beforeStop({ containerName: name, persistenceHash: HASH, reason: reason === 'delegated-task-parked' ? 'park' : 'close' });
        return { removedGuestPaths: [], retainedGuestPaths: [], workspaceDecisionReason: 'stopped' };
      }),
    });
    const first = launched('sulla-agent-job-7-0');
    const factory = vi.fn(async() => launched('sulla-agent-job-7-0'));
    const lifecycle = new ParkedContainerLifecycle(first, factory);

    await lifecycle.parkFor('child_park');
    expect(first.close).toHaveBeenCalledWith('delegated-task-parked', 'ParkedContainerLifecycle.park');
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.read('app/NOTES.md')).toBe('untracked notes\n');

    await lifecycle.resumeFor('child_park');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(lifecycle.execute(() => 'next turn')).toBe('next turn');
  });

  it('keeps the container for settlements that do not park the task', async() => {
    // risk: stopping a container in the middle of a live turn
    const close = vi.fn(async() => ({ removedGuestPaths: [], retainedGuestPaths: [], workspaceDecisionReason: '' }));
    const lifecycle = new ParkedContainerLifecycle({ containerName: 'c', workspacePath: '/workspace', execute: action => action(), close }, vi.fn());

    for (const settlement of ['terminal', 'remind', 'fail']) await lifecycle.parkFor(settlement);

    expect(close).not.toHaveBeenCalled();
    expect(ParkedContainerLifecycle.releasesContainer('wait_park')).toBe(true);
  });
});

describe('C4 finished: deps deleted at once on return', () => {
  it('deletes deps when the task returns its result and the container closes, keeping unpushed work', async() => {
    // risk: finished containers sit on gigabytes of deps for the 1 h retention window
    const h = setup();

    await h.hook().beforeStop({ containerName: 'sulla-agent-job-7-0', persistenceHash: HASH, reason: 'close' });

    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.exists('app/packages/web/node_modules')).toBe(false);
    expect(h.workspace.exists('app/src/feature.js')).toBe(true);
    expect(h.workspace.commitCount()).toBe(2);
    expect(h.workspace.read('app/build/tracked.js')).toBe('tracked build script\n');
  });
});

describe('C8 top-level chat: C2 cleanup, never removed', () => {
  it('reclaims a chat container on park without any stop or remove command', async() => {
    // risk: a chat waiting on the human loses its container or its uncommitted work
    const h = setup('chat-thread-9');

    await h.hook().beforeStop({ containerName: 'sulla-agent-chat-thread-9', persistenceHash: HASH, reason: 'park' });

    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.read('app/src/index.js')).toContain('uncommitted edit');
    // Only the reclaim script ran inside the container: no docker stop/rm/kill.
    expect(h.runner.execs).toHaveLength(1);
    expect(h.runner.execs[0].args.slice(0, 2)).toEqual(['sh', '-c']);
  });
});
