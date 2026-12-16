// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentContainerWorkspaceLocator } from '@pkg/main/agentContainerLifecycle/AgentContainerWorkspaceLocator';
import { AgentDependencyIdleReclaimPass, type DependencyReclaimWorkspaceGate } from '@pkg/main/agentContainerLifecycle/AgentDependencyIdleReclaimPass';
import { AgentDependencyIdleReclaimScheduler } from '@pkg/main/agentContainerLifecycle/AgentDependencyIdleReclaimScheduler';
import { AgentDependencyReclaimer } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimer';
import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';

import { DependencyReclaimWorkspaceFixture, LocalCommandRunner } from './DependencyReclaimFixture';

const MINUTE = 60_000;
const HASH = '0123456789abcdef0123456789abcdef';

/** Answers `docker ps` / `docker inspect` from a list of containers and records every command. */
class FakeDocker {
  readonly commands: string[][] = [];
  constructor(readonly containers: Array<Record<string, any>>) {}

  async run(args: string[]): Promise<string> {
    this.commands.push(args);
    if (args[0] === 'ps') return this.containers.map(item => item.Id).join('\n');
    if (args[0] === 'inspect') {
      const wanted = args.slice(1);
      return JSON.stringify(this.containers.filter(item => wanted.includes(item.Id) || wanted.includes(item.Name.slice(1))));
    }
    throw new Error(`unexpected docker ${ args.join(' ') }`);
  }

  mutations(): string[][] {
    return this.commands.filter(args => !['ps', 'inspect'].includes(args[0]));
  }
}

function container(options: { id: string; jobId: string; running: boolean; workingDir: string; upperDir?: string }): Record<string, any> {
  return {
    Id:          options.id,
    Name:        `/sulla-agent-${ options.id }`,
    State:       { Running: options.running },
    Config:      { WorkingDir: options.workingDir, Labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': options.jobId, 'com.sulla.persistence-hash': HASH } },
    GraphDriver: { Name: 'overlay2', Data: { UpperDir: options.upperDir ?? '/var/lib/docker/overlay2/x/diff' } },
  };
}

class PassHarness {
  readonly workspace: DependencyReclaimWorkspaceFixture;
  readonly runner = new LocalCommandRunner();
  readonly logs: string[] = [];
  readonly settings = { agentLifecycleEnabled: true, depsIdleMs: 15 * MINUTE };
  now = Date.now();
  docker!: FakeDocker;
  /** The real shared-gate class (required by the pass), one instance per harness. */
  gate: DependencyReclaimWorkspaceGate = new AgentWorkspaceRemovalGate();
  private passInstance?: AgentDependencyIdleReclaimPass;

  constructor(readonly stopped = false) {
    this.workspace = stopped
      ? new DependencyReclaimWorkspaceFixture(base => path.join(base, 'upper', 'diff', base, 'conversations', HASH, 'workspace'))
      : new DependencyReclaimWorkspaceFixture(base => path.join(base, 'conversations', HASH, 'workspace'));
  }

  get conversationsRoot(): string { return path.join(this.workspace.base, 'conversations') }
  get workingDir(): string { return path.join(this.conversationsRoot, HASH, 'workspace', 'app') }

  withContainer(jobId: string, running = !this.stopped): this {
    this.docker = new FakeDocker([container({ id: 'c1', jobId, running, workingDir: this.workingDir, upperDir: path.join(this.workspace.base, 'upper', 'diff') })]);
    return this;
  }

  pass(): AgentDependencyIdleReclaimPass {
    const log = { info: (line: string) => this.logs.push(line), warn: (line: string) => this.logs.push(line) };
    this.passInstance ??= new AgentDependencyIdleReclaimPass(
      new AgentContainerWorkspaceLocator(this.docker, this.conversationsRoot),
      new AgentDependencyReclaimer(this.runner, this.runner, log, [this.conversationsRoot], undefined, 30_000, this.workspace.proc),
      { read: async() => this.settings },
      log,
      { now: () => this.now },
      this.gate,
    );
    return this.passInstance;
  }
}

let harness: PassHarness | undefined;
const setup = (stopped = false) => (harness = new PassHarness(stopped));
afterEach(() => { harness?.workspace.dispose(); harness = undefined });

describe('C1 idle pass: running agent containers', () => {
  it('reclaims a running container whose last install was 20 min ago, inside the container, keeping unsaved work', async() => {
    // risk: data loss — the checkout or uncommitted/unpushed work removed with the deps
    const h = setup().withContainer('job-1');
    h.workspace.ageEverything(h.now - 20 * MINUTE);

    const summary = await h.pass().run();

    expect(summary).toMatchObject({ status: 'completed', checked: 1, reclaimed: 1 });
    expect(summary.bytesFreed).toBeGreaterThan(100 * 1024);
    expect(h.runner.execs.map(item => item.containerName)).toEqual(['sulla-agent-c1']);
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.read('app/src/index.js')).toContain('uncommitted edit');
    expect(h.workspace.read('app/NOTES.md')).toBe('untracked notes\n');
    expect(h.workspace.commitCount()).toBe(2);
    expect(h.docker.mutations()).toEqual([]);
    expect(h.logs.some(line => line.includes('sulla-agent-c1') && line.includes(`hash=${ HASH }`) && line.includes('freed='))).toBe(true);
  });

  it('leaves a container alone when its last install was under 15 min ago', async() => {
    // risk: deleting deps mid-task forces an expensive reinstall
    const h = setup().withContainer('job-1');
    h.workspace.ageEverything(h.now - 10 * MINUTE);

    const summary = await h.pass().run();

    expect(summary).toMatchObject({ reclaimed: 0, skipped: { 'recent-activity': 1 } });
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);
  });

  it('never deletes during a running install, and waits 15 min after the install was last seen (break-it: mid-install timer)', async() => {
    // risk: an install whose extracted files carry old mtimes looks idle on disk
    const h = setup().withContainer('job-1');
    h.workspace.ageEverything(h.now - 60 * MINUTE);
    h.workspace.runningProcess(321, ['node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'ci']);

    expect(await h.pass().run()).toMatchObject({ reclaimed: 0, skipped: { busy: 1 } });
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);

    // The install finished 5 min later; files still look old, but it was seen running 5 min ago.
    const { rmSync } = await import('node:fs');
    rmSync(path.join(h.workspace.proc, '321'), { recursive: true });
    h.now += 5 * MINUTE;
    expect(await h.pass().run()).toMatchObject({ reclaimed: 0, skipped: { 'recently-busy': 1 } });
    expect(h.workspace.exists('app/node_modules/left-pad/index.js')).toBe(true);

    h.now += 15 * MINUTE;
    expect(await h.pass().run()).toMatchObject({ reclaimed: 1 });
    expect(h.workspace.exists('app/node_modules')).toBe(false);
  });

  it('does nothing when the agent lifecycle setting is off', async() => {
    // risk: the user switched the lifecycle off and files are still deleted
    const h = setup().withContainer('job-1');
    h.workspace.ageEverything(h.now - 60 * MINUTE);
    h.settings.agentLifecycleEnabled = false;

    expect(await h.pass().run()).toMatchObject({ status: 'disabled', checked: 0 });
    expect(h.runner.execs).toEqual([]);
    expect(h.docker.commands).toEqual([]);
    expect(h.workspace.exists('app/node_modules')).toBe(true);
  });
});

describe('C1 idle pass: parked (stopped) agent containers', () => {
  it('reclaims through the overlay writable layer when the container is stopped', async() => {
    // risk: parked containers keep gigabytes of deps on the VM disk
    const h = setup(true).withContainer('job-1');
    h.workspace.ageEverything(h.now - 20 * MINUTE);

    const summary = await h.pass().run();

    expect(summary).toMatchObject({ reclaimed: 1 });
    expect(h.runner.execs).toEqual([]); // no docker exec into a stopped container
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.workspace.read('app/NOTES.md')).toBe('untracked notes\n');
    expect(h.docker.mutations()).toEqual([]);
  });

  it('skips a stopped container that a wake restarted after the listing', async() => {
    // risk: deleting files from an overlay while the woken agent is using it
    const h = setup(true).withContainer('job-1');
    h.workspace.ageEverything(h.now - 20 * MINUTE);
    const original = h.docker.run.bind(h.docker);
    let inspections = 0;
    vi.spyOn(h.docker, 'run').mockImplementation(async(args) => {
      if (args[0] === 'inspect' && ++inspections > 1) h.docker.containers[0].State.Running = true;
      return original(args);
    });

    expect(await h.pass().run()).toMatchObject({ reclaimed: 0, skipped: { restarted: 1 } });
    expect(h.workspace.exists('app/node_modules')).toBe(true);
  });

  it('skips a stopped container whose workspace gate is held by a removal or launch', async() => {
    // risk: racing the container remover or a relaunch on the same workspace
    const h = setup(true).withContainer('job-1');
    h.workspace.ageEverything(h.now - 20 * MINUTE);
    const gate = new AgentWorkspaceRemovalGate();
    h.gate = gate;
    let releaseLaunch!: () => void;
    const launch = gate.runExclusive(HASH, () => new Promise<void>(resolve => { releaseLaunch = resolve }), 'launch');

    const summary = await h.pass().run();
    releaseLaunch();
    await launch;

    expect(summary).toMatchObject({ reclaimed: 0, skipped: { 'gate-held': 1 } });
    expect(h.workspace.exists('app/node_modules')).toBe(true);
  });

  it('reclaims a stopped container through the real gate once nobody holds it, and releases the gate', async() => {
    // risk: deadlock — the required gate must not block an uncontended reclaim or stay held after it
    const h = setup(true).withContainer('job-1');
    h.workspace.ageEverything(h.now - 20 * MINUTE);
    const gate = new AgentWorkspaceRemovalGate();
    h.gate = gate;

    expect(await h.pass().run()).toMatchObject({ reclaimed: 1 });
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(gate.isHeld(HASH)).toBe(false);
  });
});

describe('C8 top-level chat containers', () => {
  it('get idle dependency cleanup but are never stopped or removed', async() => {
    // risk: a chat waiting on the human for hours loses its container
    const h = setup().withContainer('chat-thread-42');
    h.workspace.ageEverything(h.now - 3 * 60 * MINUTE);

    const summary = await h.pass().run();
    const locator = new AgentContainerWorkspaceLocator(h.docker, h.conversationsRoot);

    expect(locator.isTopLevelChat((await locator.listAgentContainers())[0])).toBe(true);
    expect(summary).toMatchObject({ reclaimed: 1 });
    expect(h.workspace.exists('app/node_modules')).toBe(false);
    expect(h.docker.mutations()).toEqual([]); // no docker stop / rm / kill
    expect(h.workspace.read('app/src/index.js')).toContain('uncommitted edit');
  });
});

describe('C1 idle scheduler', () => {
  it('runs one pass at a time and keeps going after a failed pass', async() => {
    // risk: overlapping passes deleting the same tree twice, or one error stopping reclaim forever
    let release!: () => void;
    const runs = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ status: 'completed', checked: 1, reclaimed: 1, bytesFreed: 10, skipped: {} }) }))
      .mockRejectedValueOnce(new Error('docker down'))
      .mockResolvedValue({ status: 'completed', checked: 0, reclaimed: 0, bytesFreed: 0, skipped: {} });
    const logs: string[] = [];
    const scheduler = new AgentDependencyIdleReclaimScheduler({ run: runs }, { info: line => logs.push(line), warn: line => logs.push(line) });

    const first = scheduler.runNow();
    const joined = scheduler.runNow();
    await vi.waitFor(() => expect(runs).toHaveBeenCalledTimes(1));
    release();
    await Promise.all([first, joined]);
    await scheduler.runNow();
    await scheduler.runNow();

    expect(runs).toHaveBeenCalledTimes(3);
    expect(logs).toEqual(expect.arrayContaining([expect.stringContaining('freed=10'), expect.stringContaining('docker down')]));
  });
});
