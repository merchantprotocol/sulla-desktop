// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// C2'/C4'/C8: only terminal agent jobs/tasks become container-removal candidates
// after their grace period, with Git proof or a verified recovery backup. Under
// low disk the grace shortens to one hour and rebuildable deps are reclaimed
// first; running agents and chats are never removed. Every removal uses the
// single gated AgentContainerRemover.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type { AgentContainerInventoryPort, AgentWorkspaceContainerReferencePort } from '@pkg/main/agentContainerPrune/AgentContainerInventory';
import { AgentWorkspaceGitStateReporter } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
import { AgentWorkspaceOwnershipResolver } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceSweeper } from '@pkg/main/agentContainerPrune/AgentWorkspaceSweeper';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import type { AgentContainerDependencyReclaimerPort, AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';
import { AgentContainerPruneConfig } from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import { AgentContainerPruner } from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import type {
  AgentContainerInventoryItem,
  AgentContainerJobState,
  AgentWorkspaceContainerReference,
  DiskUsageSnapshot,
} from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { AgentContainerRemover } from '@pkg/main/agentContainerPrune/AgentContainerRemover';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const MIN = 60_000;
const GB = 1024 ** 3;
const TOTAL = 63 * GB;
const FINISHED: AgentContainerJobState = { status: 'found', jobStatus: 'completed', taskStatus: 'completed' };
const FINISHED_OLD: AgentContainerJobState = { ...FINISHED, finishedAtMs: NOW - 7 * 60 * MIN };
const STOPPED: AgentContainerJobState = { status: 'found', jobStatus: 'stopped', taskStatus: 'stopped' };
const FAILED: AgentContainerJobState = { status: 'found', jobStatus: 'failed', taskStatus: 'error' };
const RUNNING: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'running' };
const HOUR = 60 * MIN;
const SETTINGS: AgentContainerLifecycleSettings = {
  enabled: true,
  idleRetentionMs: 24 * HOUR,
  lowDiskTriggerFreeBytes: 8 * GB,
  lowDiskTargetFreeBytes: 15 * GB,
  terminalGraceMs: 6 * HOUR,
  recoveryGraceMs: 6 * HOUR,
  lowDiskGraceMs: HOUR,
};

function hashOf(id: string): string {
  return id.padEnd(32, '0').slice(0, 32).replace(/[^a-f0-9]/g, 'a');
}

function agent(id: string, idleMs: number, overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
  return {
    id,
    name: `sulla-agent-${ id }-0-gen`,
    labels: {
      'com.sulla.workload': 'agent', 'com.sulla.job-id': id, 'com.sulla.task-index': '0',
      'com.sulla.persistence-hash': hashOf(id), 'com.sulla.persistence-kind': 'delegated', 'com.sulla.thread-id': `thread-${ id }`,
    },
    running: false,
    status: 'exited',
    finishedAtMs: NOW - idleMs,
    createdAtMs: NOW - idleMs - MIN,
    startedAt: '2026-12-11T00:00:00.000Z',
    sizeRwBytes: GB,
    persistenceHash: hashOf(id),
    ...overrides,
  };
}

function chat(id: string, idleMs: number): AgentContainerInventoryItem {
  const base = agent(id, idleMs);
  return { ...base, name: `sulla-agent-chat-${ id }`, labels: { ...base.labels, 'com.sulla.job-id': `chat-${ id }`, 'com.sulla.persistence-kind': 'conversation' } };
}

/** A Docker stand-in: removing a container frees its SizeRw on the VM disk. */
class World implements AgentContainerInventoryPort, AgentWorkspaceContainerReferencePort {
  readonly containers = new Map<string, AgentContainerInventoryItem>();
  readonly jobs = new Map<string, AgentContainerJobState>();
  readonly removed: string[] = [];
  readonly stopped: string[] = [];
  readonly events: string[] = [];
  freeBytes = 40 * GB;
  failRemoveOnce = new Set<string>();
  beforeRemove?: (id: string) => Promise<void>;
  removing = 0;
  maxRemoving = 0;

  add(container: AgentContainerInventoryItem, state?: AgentContainerJobState): this {
    this.containers.set(container.id, container);
    if (state) this.jobs.set(container.labels['com.sulla.job-id'], state);
    return this;
  }

  async listAgentContainers(): Promise<AgentContainerInventoryItem[]> {
    return [...this.containers.values()].map(item => ({ ...item }));
  }

  async listWorkspaceReferences(): Promise<AgentWorkspaceContainerReference[]> {
    return [...this.containers.values()].map(item => ({
      id: item.id,
      name: item.name,
      labels: item.labels,
      mountSources: item.mountSources ?? [],
      persistenceHash: item.persistenceHash ?? null,
    }));
  }

  async inspect(id: string): Promise<AgentContainerInventoryItem> {
    const found = this.containers.get(id);
    if (!found) throw new Error(`Error: No such container: ${ id }`);
    return { ...found };
  }

  async removeStopped(id: string): Promise<void> {
    this.removing++;
    this.maxRemoving = Math.max(this.maxRemoving, this.removing);
    try {
      await this.beforeRemove?.(id);
    } finally {
      this.removing--;
    }
    if (this.failRemoveOnce.delete(id)) throw new Error('app quit mid-removal');
    const found = this.containers.get(id);
    if (!found) throw new Error(`Error: No such container: ${ id }`);
    this.containers.delete(id);
    this.removed.push(id);
    this.events.push(`rm:${ id }`);
    this.freeBytes += found.sizeRwBytes ?? 0;
  }

  async stopRunning(id: string): Promise<void> {
    const found = this.containers.get(id);
    if (!found?.running) throw new Error(`not running: ${ id }`);
    this.containers.set(id, { ...found, running: false, status: 'exited', finishedAtMs: NOW, finishedAt: new Date(NOW).toISOString() });
    this.stopped.push(id);
    this.events.push(`stop:${ id }`);
  }

  snapshot(): DiskUsageSnapshot {
    const reading = { ok: true as const, reading: { usedPercent: 100 * (1 - this.freeBytes / TOTAL), totalBytes: TOTAL, freeBytes: this.freeBytes } };
    return { vmData: reading, dockerRoot: reading, macData: { ok: true, reading: { usedPercent: 40, totalBytes: TOTAL, freeBytes: Math.floor(TOTAL * 0.6) } } };
  }
}

class Logs {
  readonly lines: Array<{ level: string; message: string }> = [];
  info = (message: string) => { this.lines.push({ level: 'info', message }) };
  warn = (message: string) => { this.lines.push({ level: 'warn', message }) };
  error = (message: string) => { this.lines.push({ level: 'error', message }) };
  matching(pattern: RegExp): string[] { return this.lines.map(line => line.message).filter(message => pattern.test(message)) }
}

class Lock {
  private held = false;
  async tryAcquire(): Promise<boolean> { if (this.held) return false; this.held = true; return true }
  async release(): Promise<void> { this.held = false }
}

class Rig {
  readonly world = new World();
  readonly logs = new Logs();
  readonly gate = new AgentWorkspaceRemovalGate();
  readonly lock = new Lock();
  readonly reclaimed: string[] = [];
  readonly yarnReclaimed: string[] = [];
  readonly yarnBusy = new Set<string>();
  reclaimBytes = 0;
  yarnBytes = 0;

  readonly reclaimer: AgentContainerDependencyReclaimerPort = {
    reclaim: async target => {
      this.reclaimed.push(target.containerId);
      this.world.events.push(`deps:${ target.containerId }`);
      this.world.freeBytes += this.reclaimBytes;
      return { bytesFreed: this.reclaimBytes, removedPaths: ['/workspace/app/node_modules'] };
    },
    reclaimYarnCache: async target => {
      this.yarnReclaimed.push(target.containerId);
      this.world.events.push(`yarn:${ target.containerId }`);
      if (this.yarnBusy.has(target.containerId)) return { bytesFreed: 0, removedPaths: [], skippedReason: 'busy' };
      this.world.freeBytes += this.yarnBytes;
      return { bytesFreed: this.yarnBytes, removedPaths: this.yarnBytes ? ['/tmp/.cache/yarn'] : [] };
    },
  };

  remover(): AgentContainerRemover {
    return new AgentContainerRemover({ inventory: this.world, gate: this.gate, logger: this.logs , gitSafety: { check: async() => ({ safe: true as const }) } });
  }

  pruner(settings: Partial<AgentContainerLifecycleSettings> = {}, workspaces?: AgentWorkspaceSweeper): AgentContainerPruner {
    const lifecycleSettings = { ...SETTINGS, ...settings };
    return new AgentContainerPruner({
      inventory: this.world,
      jobs: { getTaskState: async jobId => this.world.jobs.get(jobId) ?? { status: 'unknown' } },
      policy: new AgentContainerPruneEligibilityPolicy(lifecycleSettings.idleRetentionMs),
      usage: { read: async() => this.world.snapshot() },
      results: { read: async() => undefined, save: async() => {} },
      lock: this.lock,
      logger: this.logs,
      config: new AgentContainerPruneConfig(lifecycleSettings.idleRetentionMs, 90),
      workspaces,
      now: () => NOW,
      lifecycle: {
        settings: lifecycleSettings,
        policy: new AgentContainerLifecyclePolicy(lifecycleSettings),
        remover: this.remover(),
        reclaimer: this.reclaimer,
        concurrency: 2,
      },
    });
  }
}

let rig: Rig;
beforeEach(() => { rig = new Rig() });

describe("C2' terminal removal after six hours, no save step", () => {
  // risk: data loss — terminal containers retain a full six-hour window before safe removal.
  it.each([
    ['finished', FINISHED],
    ['stopped', STOPPED],
    ['failed', FAILED],
  ] as const)('removes a %s container idle 7 h with docker rm only, and keeps one idle 5 h', async(state, job) => {
    rig.world.add(agent('old', 7 * HOUR), job).add(agent('young', 5 * HOUR), job);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual(['old']);
    expect(rig.world.events).toEqual(['rm:old']);
    expect(rig.world.containers.has('young')).toBe(true);
    expect(result.removed).toEqual([expect.objectContaining({ id: 'old', jobId: 'old', taskIndex: 0, reason: state })]);
    expect(result.skippedCounts[`${ state }-grace-not-met`]).toBe(1);
    expect(rig.logs.matching(/Removed agent container name=sulla-agent-old-0-gen job=old reason=/)).toHaveLength(1);
  });

  // risk: data loss — a terminal DB row with a live worker is stopped only after the durable finish-time grace, then safely removed.
  it('stops a terminal running container after its six-hour finish grace, then removes it', async() => {
    const terminalRunner = agent('terminal-runner', 0, { running: true, status: 'running', finishedAtMs: null, finishedAt: null });
    rig.world.add(terminalRunner, FINISHED_OLD);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.events).toEqual(['stop:terminal-runner', 'rm:terminal-runner']);
    expect(rig.world.removed).toEqual(['terminal-runner']);
    expect(result.removed).toMatchObject([{ jobId: 'terminal-runner', finishedAt: new Date(NOW - 7 * 60 * MIN).toISOString() }]);
  });

  // risk: data accuracy — a user-chosen retention (6 h) replaces the 24 h default for every state.
  it('honours a user retention of 6 h', async() => {
    rig.world.add(agent('s6', 6 * HOUR + MIN), STOPPED).add(agent('s5', 5 * HOUR), STOPPED);

    await rig.pruner({ idleRetentionMs: 6 * HOUR }).runScheduledPass();

    expect(rig.world.removed).toEqual(['s6']);
  });

  // risk: data loss — a running agent and a task still running are never removed by the timer.
  it('never removes a running container or a task that is still running', async() => {
    rig.world
      .add(agent('run', 0, { running: true, status: 'running', finishedAtMs: null }), RUNNING)
      .add(agent('stale', 48 * HOUR), RUNNING);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['job-not-terminal']).toBe(2);
  });

  // risk: data loss — unknown job state is never treated as removable.
  it('keeps a container whose job state is unknown', async() => {
    rig.world.add(agent('unk', 48 * HOUR));

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['job-state-unknown']).toBe(1);
  });

  // risk: VM overload — on the timer path at most two docker rm calls run at once.
  it('caps timer-path removals in flight at the configured concurrency', async() => {
    for (let index = 0; index < 6; index++) rig.world.add(agent(`t${ index }`, 30 * HOUR), FINISHED);
    rig.world.beforeRemove = () => new Promise(resolve => setTimeout(resolve, 2));

    await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toHaveLength(6);
    expect(rig.world.maxRemoving).toBe(2);
  });
});

describe("C4' low disk removes oldest idle first", () => {
  // risk: disk full — deps first, then terminal containers at least 1 h old, until free > 15 GB; running and chats untouched.
  it('reclaims deps, then removes non-running containers oldest first until free > 15 GB', async() => {
    rig.world.freeBytes = 7.5 * GB;
    rig.reclaimBytes = 600 * 1024 ** 2;
    rig.world
      .add(agent('pa', 70 * MIN, { sizeRwBytes: 2 * GB }), FAILED)
      .add(agent('pb', 90 * MIN, { sizeRwBytes: 2 * GB }), FAILED)
      .add(agent('fc', 65 * MIN, { sizeRwBytes: 3 * GB }), FINISHED)
      .add(agent('ff', 120 * MIN, { sizeRwBytes: 3 * GB }), FINISHED)
      .add(agent('rd', 0, { running: true, status: 'running', finishedAtMs: null }), RUNNING)
      .add(chat('ce', 3 * 24 * HOUR));

    const result = await rig.pruner().runScheduledPass();

    expect(rig.reclaimed.sort()).toEqual(['ce', 'fc', 'ff', 'pa', 'pb']);
    const firstRemoval = rig.world.events.findIndex(event => event.startsWith('rm:'));
    expect(firstRemoval).toBeGreaterThan(0);
    expect(rig.world.events.slice(firstRemoval).some(event => event.startsWith('deps:'))).toBe(false);
    // 7.5 + 5 × 600 MiB (deps) = 10.43 -> ff (2 h idle) 13.43 -> pb (90 min) 15.43 > 15: stop before pa and fc.
    expect(rig.world.removed).toEqual(['ff', 'pb']);
    expect(rig.world.containers.has('pa')).toBe(true);
    expect(rig.world.containers.has('fc')).toBe(true);
    expect(rig.world.containers.has('rd')).toBe(true);
    expect(rig.world.containers.has('ce')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['low-disk', 'low-disk']);
    expect(rig.logs.matching(/Low disk: removed sulla-agent-ff-0-gen job=ff \(finished\) freedBytes=3221225472/)).toHaveLength(1);
    expect(rig.logs.matching(/Low disk: removed sulla-agent-pb-0-gen job=pb \(failed\) freedBytes=2147483648/)).toHaveLength(1);
    expect(rig.logs.matching(/Low disk: reclaimed dependencies from sulla-agent-pa-0-gen: freed 629145600 bytes/)).toHaveLength(1);
  });

  // risk: over-deletion — when the deps step alone reaches the target, no container is removed.
  it('stops after the deps step when that alone frees enough', async() => {
    rig.world.freeBytes = 7.5 * GB;
    rig.reclaimBytes = 4 * GB;
    rig.world.add(agent('pa', 10 * MIN), FAILED).add(agent('pb', 20 * MIN), FAILED);

    await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual([]);
  });

  // risk: data loss — a running container is never removed, even when the target is still not reached.
  it('never removes a running container and warns when the target cannot be reached', async() => {
    rig.world.freeBytes = 2 * GB;
    rig.world
      .add(agent('rd', 0, { running: true, status: 'running', finishedAtMs: null }), RUNNING)
      .add(agent('st', 2 * HOUR, { sizeRwBytes: GB }), STOPPED);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual(['st']);
    expect(rig.world.containers.has('rd')).toBe(true);
    expect(result.skippedCounts['job-not-terminal']).toBe(1);
    expect(rig.logs.matching(/still under the target after removing 1 containers/)).toHaveLength(1);
  });

  // risk: corrupting an install — pressure clears only parked/terminal Yarn caches with no install process, before any container is removed.
  it('reclaims safe parked and terminal Yarn caches before a terminal running container is stopped', async() => {
    rig.world.freeBytes = 6 * GB;
    rig.yarnBytes = 512 * 1024 ** 2;
    rig.yarnBusy.add('parked');
    rig.world
      .add(agent('parked', 0, { running: true, status: 'running', finishedAtMs: null }), { status: 'found', jobStatus: 'running', taskStatus: 'parked' })
      .add(agent('terminal', 0, { running: true, status: 'running', finishedAtMs: null, finishedAt: null }), FINISHED_OLD)
      .add(agent('active', 0, { running: true, status: 'running', finishedAtMs: null }), RUNNING);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.yarnReclaimed).toEqual(['parked', 'terminal']);
    expect(rig.world.events).toEqual(['yarn:parked', 'yarn:terminal', 'stop:terminal', 'rm:terminal']);
    expect(result.removed.map(item => item.id)).toEqual(['terminal']);
    expect(rig.logs.matching(/YARN download cache in sulla-agent-parked-0-gen job=parked freed 0\.0 MB; skipped: busy/)).toHaveLength(1);
    expect(rig.logs.matching(/YARN download cache in sulla-agent-terminal-0-gen job=terminal freed 512\.0 MB/)).toHaveLength(1);
  });

  // risk: VM overload — 20 idle agents on low disk: one removal at a time, one pass at a time, oldest first.
  it('20 idle at once with low disk: serial removals and a single-flight pass', async() => {
    for (let index = 0; index < 20; index++) rig.world.add(agent(`x${ String(index).padStart(2, '0') }`, (90 + index) * MIN, { sizeRwBytes: GB / 4 }), FAILED);
    rig.world.freeBytes = 5 * GB;
    rig.world.beforeRemove = () => new Promise(resolve => setTimeout(resolve, 1));
    const pruner = rig.pruner();

    const [first, second] = await Promise.all([pruner.runScheduledPass(), pruner.runScheduledPass()]);

    expect([first.status, second.status].sort()).toEqual(['completed', 'skipped-concurrent']);
    expect(rig.world.maxRemoving).toBe(1);
    expect(rig.world.removed).toHaveLength(20);
    expect(rig.world.removed[0]).toBe('x19');
  });
});

describe('Containers without a persistence hash are kept', () => {
  // risk: wake races removal — without a hash the remover cannot share the per-hash gate with a relaunch.
  it.each(['timer', 'low-disk'] as const)('the policy keeps a container with no persistence hash in %s mode', (mode) => {
    const policy = new AgentContainerLifecyclePolicy(SETTINGS);
    const unhashed = agent('nohash', 30 * HOUR, { persistenceHash: undefined });

    expect(policy.assess(unhashed, FINISHED, NOW, mode)).toEqual({ action: 'keep', reason: 'persistence-hash-missing', jobId: 'nohash', taskIndex: 0 });
  });

  // risk: data loss — even on low disk the pass never removes an unhashed container (deps are still reclaimed).
  it('is reclaimed but never removed by a low-disk pass', async() => {
    rig.world.freeBytes = 2 * GB;
    rig.world.add(agent('nohash', 30 * HOUR, { persistenceHash: undefined }), FINISHED);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('nohash')).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(rig.reclaimed).toEqual(['nohash']);
    expect(result.skippedCounts['persistence-hash-missing']).toBe(1);
  });
});

describe('C8 top-level chats are never removed', () => {
  // risk: data loss — a chat waiting on the human for days keeps its container on every path.
  it('never removes a chat container, even 30 days idle and on low disk', async() => {
    rig.world.add(chat('c1', 30 * 24 * HOUR));
    rig.world.freeBytes = 2 * GB;

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('c1')).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
  });

  // risk: data loss — a chat is kept on the timer path too.
  it('never removes a chat container on the timer path', async() => {
    rig.world.add(chat('c2', 30 * 24 * HOUR));

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('c2')).toBe(true);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
  });
});

describe('Legacy timer/pressure path uses the same gated remover', () => {
  // risk: double ownership — with the lifecycle timers off, the pressure path still respects a launch holding the gate.
  it('pressure path removes without a save step but skips a container whose gate a launch holds', async() => {
    rig.world.freeBytes = 3 * GB; // ~95% used
    rig.world.add(agent('lg', 10 * MIN), FINISHED).add(agent('held', 20 * MIN), FINISHED);
    let releaseLaunch!: () => void;
    const launch = rig.gate.runExclusive(hashOf('held'), () => new Promise<void>(resolve => { releaseLaunch = resolve }), 'launch');

    const result = await rig.pruner({ enabled: false }).runScheduledPass();
    releaseLaunch();
    await launch;

    expect(result.path).toBe('pressure');
    expect(rig.world.removed).toEqual(['lg']);
    expect(rig.world.containers.has('held')).toBe(true);
    expect(result.skippedCounts['gate-held-by-launch']).toBe(1);
  });
});

describe('Removal re-checks: waiting launch, held gate, restart, manual docker rm', () => {
  // risk: double ownership — a launch holding the gate makes the removal skip that container this pass.
  it('skips a container whose workspace gate is held by a launch', async() => {
    rig.world.add(agent('g1', 30 * HOUR), FAILED);
    let releaseLaunch!: () => void;
    const launch = rig.gate.runExclusive(hashOf('g1'), () => new Promise<void>(resolve => { releaseLaunch = resolve }), 'launch');

    const result = await rig.pruner().runScheduledPass();
    releaseLaunch();
    await launch;

    expect(rig.world.containers.has('g1')).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['gate-held-by-launch']).toBe(1);
    expect(rig.logs.matching(/Kept sulla-agent-g1-0-gen: its workspace is held by a launch in progress/)).toHaveLength(1);
  });

  // risk: wake races removal — a launch that queues on the hash during the re-check wins; docker rm never runs.
  it('abandons the removal when a launch queues on the hash during the re-check', async() => {
    rig.world.add(agent('w1', 30 * HOUR), FAILED);
    const realInspect = rig.world.inspect.bind(rig.world);
    let wake: Promise<boolean> | undefined;
    rig.world.inspect = async id => {
      const found = await realInspect(id);
      wake ??= rig.gate.runExclusive(hashOf('w1'), async() => rig.world.containers.has('w1'), 'launch');
      return found;
    };

    const result = await rig.pruner().runScheduledPass();

    expect(await wake).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['launch-waiting']).toBe(1);
    expect(rig.logs.matching(/a launch queued on its workspace during the re-check/)).toHaveLength(1);
    expect(rig.gate.hasWaiter(hashOf('w1'))).toBe(false);
  });

  // risk: wake races removal — a launch already waiting on the hash keeps the container without entering the gate.
  it('skips without entering the gate when a launch is already waiting on the hash', async() => {
    const target = agent('w2', 30 * HOUR);
    rig.world.add(target, FAILED);
    let releaseFirst!: () => void;
    const first = rig.gate.runExclusive(hashOf('w2'), () => new Promise<void>(resolve => { releaseFirst = resolve }), 'launch');
    const second = rig.gate.runExclusive(hashOf('w2'), async() => undefined, 'launch');
    expect(rig.gate.hasWaiter(hashOf('w2'))).toBe(true);
    const stillRemovable = vi.fn(async() => true);

    const outcome = await rig.remover().remove({ container: target, reason: 'failed', stillRemovable });
    releaseFirst();
    await Promise.all([first, second]);

    expect(outcome).toEqual({ status: 'skipped', reason: 'launch-waiting' });
    expect(stillRemovable).not.toHaveBeenCalled();
    expect(rig.world.removed).toEqual([]);
  });

  // risk: data loss — a container restarted (new StartedAt/FinishedAt) or running since the assessment is kept.
  it.each([
    ['StartedAt', { startedAt: '2026-12-11T11:59:59.000Z' }],
    ['FinishedAt', { finishedAt: '2026-12-11T11:59:59.123456789Z' }],
    ['running', { running: true, status: 'running' }],
  ] as const)('keeps a container whose %s changed between assess and re-inspect', async(_field, change) => {
    rig.world.add(agent('state-race', 30 * HOUR), FAILED);
    const inspect = rig.world.inspect.bind(rig.world);
    rig.world.inspect = vi.fn(async(id: string) => ({ ...await inspect(id), ...change }));

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('state-race')).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['recheck-not-removable']).toBe(1);
    expect(rig.logs.matching(/Kept sulla-agent-state-race-0-gen: it was woken or changed before removal/)).toHaveLength(1);
  });

  // risk: data loss — a task woken (job state back to running) since the assessment is kept.
  it('keeps a container whose job was woken between assess and re-check', async() => {
    rig.world.add(agent('woken', 30 * HOUR), FAILED);
    const inspect = rig.world.inspect.bind(rig.world);
    rig.world.inspect = async id => {
      rig.world.jobs.set('woken', RUNNING);
      return inspect(id);
    };

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['recheck-not-removable']).toBe(1);
  });

  // risk: crash on external change — a container removed by hand (docker rm) mid-pass is skipped, not a crash.
  it('survives a manual docker rm between listing and removal', async() => {
    rig.world.add(agent('m1', 30 * HOUR), FAILED).add(agent('m2', 30 * HOUR), FAILED);
    const realInspect = rig.world.inspect.bind(rig.world);
    rig.world.inspect = async id => {
      if (id === 'm1') rig.world.containers.delete('m1');
      return realInspect(id);
    };

    const result = await rig.pruner().runScheduledPass();

    expect(result.status).toBe('completed');
    expect(result.skippedCounts['container-disappeared']).toBe(1);
    expect(rig.world.removed).toEqual(['m2']);
  });

  // risk: inconsistent state — a failed docker rm keeps the container and the next pass finishes the job.
  it('is idempotent across a failed docker rm', async() => {
    rig.world.add(agent('r1', 30 * HOUR), FAILED);
    rig.world.failRemoveOnce.add('r1');

    const first = await rig.pruner().runScheduledPass();
    expect(rig.world.containers.has('r1')).toBe(true);
    expect(first.skippedCounts['remove-failed']).toBe(1);

    await rig.pruner().runScheduledPass();
    expect(rig.world.removed).toEqual(['r1']);
  });

  // risk: data loss — a container the remover kept still protects its workspace from the orphan sweep.
  it('does not sweep the workspace of a container kept because a launch held its gate', async() => {
    const id = 'workspace-kept';
    const hash = hashOf(id);
    rig.world.add(agent(id, 30 * HOUR), STOPPED);
    let releaseLaunch!: () => void;
    const launch = rig.gate.runExclusive(hash, () => new Promise<void>(resolve => { releaseLaunch = resolve }), 'launch');
    const removeWorkspace = vi.fn(async() => []);
    const workspaces = new AgentWorkspaceSweeper({
      directories: {
        list: vi.fn(async() => [{ hash, newestShallowMtimeMs: NOW - 8 * 24 * HOUR, legacyRepoPresent: false, unsafe: false, gitState: null }]),
        readGitStates: vi.fn(async() => new Map()),
        remove: removeWorkspace,
      },
      references: rig.world,
      owners: new AgentWorkspaceOwnershipResolver({
        taskThreads: vi.fn(async() => []),
        existingJobIds: vi.fn(async() => new Set<string>()),
      }),
      policy: new AgentWorkspaceRetentionPolicy(24 * HOUR),
      reporter: new AgentWorkspaceGitStateReporter(rig.logs),
      remover: rig.remover(),
      logger: rig.logs,
      now: () => NOW,
    });

    const result = await rig.pruner({}, workspaces).runScheduledPass();
    releaseLaunch();
    await launch;

    expect(result.skippedCounts['gate-held-by-launch']).toBe(1);
    expect(rig.world.containers.has(id)).toBe(true);
    expect(result.workspaces?.skippedCounts['container-references-workspace']).toBe(1);
    expect(removeWorkspace).not.toHaveBeenCalled();
  });
});
