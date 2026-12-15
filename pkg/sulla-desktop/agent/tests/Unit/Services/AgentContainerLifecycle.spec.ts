// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AgentWorkspaceSaveRecordStore } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveRecordStore';
import type { AgentWorkspaceRemovalGatePort, SavedWorkspaceLookup } from '@pkg/agent/services/AgentWorkspaceRestoreTypes';
import type {
  AgentWorkspaceExcludedFile,
  AgentWorkspaceSaveOptions,
  AgentWorkspaceSaveOutcome,
  AgentWorkspaceSaverPort,
  AgentWorkspaceSaveTarget,
  SavedWorkspaceBundle,
} from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveTypes';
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
import { AgentContainerSaveThenRemove } from '@pkg/main/agentContainerPrune/AgentContainerSaveThenRemove';

const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const MIN = 60_000;
const GB = 1024 ** 3;
const TOTAL = 63 * GB;
const PARKED: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'parked' };
const FINISHED: AgentContainerJobState = { status: 'found', jobStatus: 'completed', taskStatus: 'completed' };
const STOPPED: AgentContainerJobState = { status: 'found', jobStatus: 'stopped', taskStatus: 'stopped' };
const FAILED: AgentContainerJobState = { status: 'found', jobStatus: 'failed', taskStatus: 'error' };
const RUNNING: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'running' };
const SETTINGS: AgentContainerLifecycleSettings = {
  enabled: true,
  parkedSaveAfterMs: 60 * MIN,
  finishedRetentionMs: 120 * MIN,
  stoppedRemoveMs: 5 * MIN,
  lowDiskTriggerFreeBytes: 10 * GB,
  lowDiskTargetFreeBytes: 15 * GB,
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

function bundleFor(id: string, pushFailure: string): SavedWorkspaceBundle {
  return {
    relativePath: 'app', branch: `agent/${ id }`, head: 'e'.repeat(40), wipCommit: 'e'.repeat(40),
    path: `/userData/agent-workspace-save-records/${ hashOf(id) }/app-1234abcd.bundle`, bytes: 2048, sha256: '0'.repeat(64), pushFailure,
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
  readonly events: string[] = [];
  freeBytes = 40 * GB;
  failRemoveOnce = new Set<string>();
  beforeRemove?: (id: string) => Promise<void>;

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
    await this.beforeRemove?.(id);
    if (this.failRemoveOnce.delete(id)) throw new Error('app quit mid-removal');
    const found = this.containers.get(id);
    if (!found) throw new Error(`Error: No such container: ${ id }`);
    this.containers.delete(id);
    this.removed.push(id);
    this.events.push(`rm:${ id }`);
    this.freeBytes += found.sizeRwBytes ?? 0;
  }

  snapshot(): DiskUsageSnapshot {
    const reading = { ok: true as const, reading: { usedPercent: 100 * (1 - this.freeBytes / TOTAL), totalBytes: TOTAL, freeBytes: this.freeBytes } };
    return { vmData: reading, dockerRoot: reading, macData: { ok: true, reading: { usedPercent: 40, totalBytes: TOTAL, freeBytes: Math.floor(TOTAL * 0.6) } } };
  }
}

class FakeSaver implements AgentWorkspaceSaverPort {
  readonly calls: string[] = [];
  readonly bundleMode = new Map<string, boolean>();
  readonly outcomes = new Map<string, AgentWorkspaceSaveOutcome>();
  inFlight = 0;
  maxInFlight = 0;
  hold?: Promise<void>;

  constructor(private readonly world: World) {}

  readonly failOnExcluded = new Map<string, boolean>();

  async save(target: AgentWorkspaceSaveTarget, options: AgentWorkspaceSaveOptions = {}): Promise<AgentWorkspaceSaveOutcome> {
    this.bundleMode.set(target.containerId, options.bundleOnPushFailure === true);
    this.failOnExcluded.set(target.containerId, options.failOnExcludedFiles === true);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.calls.push(target.containerId);
    this.world.events.push(`save:${ target.containerId }`);
    await (this.hold ?? new Promise(resolve => setTimeout(resolve, 1)));
    this.inFlight--;
    return this.outcomes.get(target.containerId) ?? {
      ok: true,
      repos: [{ relativePath: 'app', remoteUrl: 'https://github.com/acme/app.git', branch: `agent/${ target.containerId }`, head: 'a'.repeat(40), wipCommit: 'a'.repeat(40) }],
      states: [{ relativePath: 'app', branch: `agent/${ target.containerId }`, head: 'b'.repeat(40), dirtyFiles: 2, unpushedCommits: 1 }],
    };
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
  readonly saver = new FakeSaver(this.world);
  readonly logs = new Logs();
  readonly gate = new AgentWorkspaceRemovalGate();
  readonly lock = new Lock();
  readonly recordDir = mkdtempSync(path.join(tmpdir(), 'sulla-records-'));
  readonly records = new AgentWorkspaceSaveRecordStore(this.recordDir, () => NOW);
  readonly reclaimed: string[] = [];
  reclaimBytes = 0;

  readonly reclaimer: AgentContainerDependencyReclaimerPort = {
    reclaim: async target => {
      this.reclaimed.push(target.containerId);
      this.world.events.push(`deps:${ target.containerId }`);
      this.world.freeBytes += this.reclaimBytes;
      return { bytesFreed: this.reclaimBytes, removedPaths: ['/workspace/app/node_modules'] };
    },
  };

  pruner(settings: Partial<AgentContainerLifecycleSettings> = {}, workspaces?: AgentWorkspaceSweeper): AgentContainerPruner {
    const lifecycleSettings = { ...SETTINGS, ...settings };
    const recordsWithEvents = {
      write: async(record: Parameters<AgentWorkspaceSaveRecordStore['write']>[0]) => {
        this.world.events.push(`record:${ record.persistenceHash }`);
        await this.records.write(record);
      },
    };
    return new AgentContainerPruner({
      inventory: this.world,
      jobs: { getTaskState: async jobId => this.world.jobs.get(jobId) ?? { status: 'unknown' } },
      policy: new AgentContainerPruneEligibilityPolicy(lifecycleSettings.finishedRetentionMs),
      usage: { read: async() => this.world.snapshot() },
      results: { read: async() => undefined, save: async() => {} },
      lock: this.lock,
      logger: this.logs,
      config: new AgentContainerPruneConfig(lifecycleSettings.finishedRetentionMs, 90),
      workspaces,
      now: () => NOW,
      lifecycle: {
        settings: lifecycleSettings,
        policy: new AgentContainerLifecyclePolicy(lifecycleSettings),
        remover: new AgentContainerSaveThenRemove({ inventory: this.world, saver: this.saver, records: recordsWithEvents, gate: this.gate, logger: this.logs, now: () => NOW }),
        reclaimer: this.reclaimer,
        concurrency: 2,
      },
    });
  }

  dispose(): void {
    rmSync(this.recordDir, { recursive: true, force: true });
  }
}

let rig: Rig;
beforeEach(() => { rig = new Rig() });
afterEach(() => rig.dispose());

describe('C2 parked save-and-remove', () => {
  // risk: data loss — a parked agent's container is removed only after its work is verified on GitHub and recorded.
  it('after 1 h parked: saves, writes the record, then docker rm -v — in that order', async() => {
    const parked = agent('p1', 61 * MIN);
    rig.world.add(parked, PARKED);

    const result = await rig.pruner().runScheduledPass();

    expect(result.removed.map(item => item.id)).toEqual(['p1']);
    expect(result.removed[0].reason).toBe('parked');
    expect(rig.world.events).toEqual(['save:p1', `record:${ hashOf('p1') }`, 'rm:p1']);
    const record = await rig.records.find(hashOf('p1'));
    expect(record).toMatchObject({ persistenceHash: hashOf('p1'), kind: 'delegated', jobId: 'p1', taskIndex: 0, threadId: 'thread-p1', reason: 'parked' });
    expect(record?.repos[0]).toMatchObject({ branch: 'agent/p1', remoteUrl: 'https://github.com/acme/app.git' });
  });

  // risk: premature removal — a container parked under an hour keeps its checkout and is not even saved.
  it('keeps a container parked for under 1 h untouched', async() => {
    rig.world.add(agent('p2', 59 * MIN), PARKED);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual([]);
    expect(rig.saver.calls).toEqual([]);
    expect(result.skippedCounts['parked-timer-not-met']).toBe(1);
  });

  // risk: data loss — ABSOLUTE RULE: push fails (network off / no remote) => nothing removed, one clear log line, no record.
  it('push fails: nothing is removed, no record is written, and exactly one log line says why', async() => {
    rig.world.add(agent('p3', 3 * 60 * MIN), PARKED);
    rig.saver.outcomes.set('p3', { ok: false, reason: 'app: push failed: Could not resolve host: github.com', states: [{ relativePath: 'app', branch: 'agent/p3', head: 'c'.repeat(40), dirtyFiles: 1, unpushedCommits: 2 }] });

    const result = await rig.pruner().runScheduledPass();

    expect(rig.saver.bundleMode.get('p3')).toBe(false);
    expect(rig.world.containers.has('p3')).toBe(true);
    expect(await rig.records.find(hashOf('p3'))).toBeNull();
    expect(result.skippedCounts['save-failed']).toBe(1);
    const lines = rig.logs.matching(/sulla-agent-p3/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Kept sulla-agent-p3-0-gen \(parked\): its work is not safely on GitHub or in a verified bundle — app: push failed: Could not resolve host/);
  });

  // risk: data loss — a different Docker run must not be removed using a save record from the prior run.
  it.each([
    ['StartedAt', { startedAt: '2026-12-11T11:59:59.000Z' }],
    ['FinishedAt', { finishedAt: '2026-12-11T11:59:59.123456789Z' }],
  ] as const)('keeps a container when %s changes after saving', async(_field, change) => {
    rig.world.add(agent('state-race', 61 * MIN), PARKED);
    const inspect = rig.world.inspect.bind(rig.world);
    let inspectionCount = 0;
    rig.world.inspect = vi.fn(async(id: string) => {
      const result = await inspect(id);
      inspectionCount++;
      return inspectionCount === 2 ? { ...result, ...change } : result;
    });

    await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('state-race')).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(rig.logs.matching(/StartedAt or FinishedAt state changed during the save/)).toHaveLength(1);
  });
});

describe('C4 finished removal after 2 h', () => {
  // risk: reopen breakage — inside the 2 h reopen window the container stays so a reopen reuses it.
  it('keeps a finished container for the 2 h reopen window, then saves and removes it', async() => {
    rig.world.add(agent('f1', 119 * MIN), FINISHED).add(agent('f2', 121 * MIN), FINISHED);

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('f1')).toBe(true);
    expect(rig.world.removed).toEqual(['f2']);
    expect(result.skippedCounts['finished-timer-not-met']).toBe(1);
    expect(await rig.records.find(hashOf('f2'))).toMatchObject({ reason: 'finished' });
  });
});

describe('C5 stopped/failed removed within 5 min, unpushable work bundled', () => {
  // risk: disk bloat — a stopped agent's container goes on the first pass after 5 min, its work pushed.
  it('removes a stopped container after 5 min once its work is pushed', async() => {
    rig.world.add(agent('s1', 6 * MIN), STOPPED).add(agent('s2', 4 * MIN), STOPPED);

    await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual(['s1']);
    expect(await rig.records.find(hashOf('s1'))).toMatchObject({ reason: 'stopped' });
  });

  // risk: data loss — ABSOLUTE RULE: push impossible -> bundle written and verified -> recorded -> only then removed.
  it('push impossible for a failed task: records the verified bundle (plus a human summary), then removes', async() => {
    rig.world.add(agent('s3', 6 * MIN), FAILED);
    rig.saver.outcomes.set('s3', {
      ok: true,
      repos: [],
      states: [{ relativePath: 'app', branch: 'agent/s3', head: 'd'.repeat(40), dirtyFiles: 3, unpushedCommits: 2 }],
      bundles: [bundleFor('s3', 'no origin remote')],
    });

    await rig.pruner().runScheduledPass();

    expect(rig.saver.bundleMode.get('s3')).toBe(true);
    expect(rig.world.events).toEqual(['save:s3', `record:${ hashOf('s3') }`, 'rm:s3']);
    const record = await rig.records.find(hashOf('s3'));
    expect(record).toMatchObject({ reason: 'failed', repos: [], bundles: [{ relativePath: 'app', path: `/userData/agent-workspace-save-records/${ hashOf('s3') }/app-1234abcd.bundle`, bytes: 2048 }] });
    expect(record?.unsavedNotes).toContain('app branch=agent/s3 head=eeeeeeeeeeee dirty=3 unpushed=2 (push impossible: no origin remote)');
    expect(rig.logs.matching(/Removed agent container sulla-agent-s3-0-gen \(failed\).*bundled app@agent\/s3/)).toHaveLength(1);
  });

  // risk: data loss — the bundle could not be written/verified/archived (or is over the cap): the container is kept.
  it('bundle write fails for a stopped task: the container is kept, no record, one log line', async() => {
    rig.world.add(agent('s5', 30 * MIN), STOPPED);
    rig.saver.outcomes.set('s5', { ok: false, reason: 'app: push failed: network is unreachable; bundle could not be written', states: [{ relativePath: 'app', branch: 'agent/s5', head: 'f'.repeat(40), dirtyFiles: 1, unpushedCommits: 0 }] });

    const result = await rig.pruner().runScheduledPass();

    expect(rig.saver.bundleMode.get('s5')).toBe(true);
    expect(rig.world.containers.has('s5')).toBe(true);
    expect(await rig.records.find(hashOf('s5'))).toBeNull();
    expect(result.skippedCounts['save-failed']).toBe(1);
    const lines = rig.logs.matching(/sulla-agent-s5/);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/Kept sulla-agent-s5-0-gen \(stopped\): .*bundle could not be written/);
  });

  // risk: unrecorded loss — when even the git state cannot be read, nothing is recorded, so nothing is removed.
  it('keeps a stopped container whose git state could not be read', async() => {
    rig.world.add(agent('s4', 30 * MIN), STOPPED);
    rig.saver.outcomes.set('s4', { ok: false, reason: 'could not locate the checkout: driver overlayfs', states: [] });

    await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('s4')).toBe(true);
    expect(await rig.records.find(hashOf('s4'))).toBeNull();
  });
});

describe('C6 low disk overrides the timers', () => {
  // risk: disk full — order is deps -> longest parked -> finished; stops at target; running agents untouched; bytes logged.
  it('reclaims deps first, then removes longest-parked then finished, re-measuring until free > 15 GB', async() => {
    rig.world.freeBytes = 8 * GB;
    rig.reclaimBytes = GB / 2;
    rig.world
      .add(agent('pa', 10 * MIN, { sizeRwBytes: 2 * GB }), PARKED)
      .add(agent('pb', 30 * MIN, { sizeRwBytes: 2 * GB }), PARKED)
      .add(agent('fc', 5 * MIN, { sizeRwBytes: 3 * GB }), FINISHED)
      .add(agent('ff', 30 * MIN, { sizeRwBytes: 3 * GB }), FINISHED)
      .add(agent('rd', 0, { running: true, status: 'running', finishedAtMs: null }), RUNNING)
      .add(chat('ce', 3 * 24 * 60 * MIN));

    const result = await rig.pruner().runScheduledPass();

    expect(rig.reclaimed.sort()).toEqual(['ce', 'fc', 'ff', 'pa', 'pb']);
    expect(rig.world.events.findIndex(event => event.startsWith('save:'))).toBeGreaterThan(rig.world.events.lastIndexOf('deps:pb'));
    // 8 + 2.5 (deps) = 10.5 -> pb 12.5 -> pa 14.5 -> ff 17.5 > 15: stop before fc.
    expect(rig.world.removed).toEqual(['pb', 'pa', 'ff']);
    expect(rig.world.containers.has('fc')).toBe(true);
    expect(rig.world.containers.has('rd')).toBe(true);
    expect(rig.world.containers.has('ce')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['low-disk', 'low-disk', 'low-disk']);
    expect(rig.logs.matching(/Low disk: removed sulla-agent-pb-0-gen \(parked, saved=pushed\) freed 2147483648 bytes/)).toHaveLength(1);
    expect(rig.logs.matching(/Low disk: reclaimed dependencies from sulla-agent-pa-0-gen: freed 536870912 bytes/)).toHaveLength(1);
  });

  // risk: over-deletion — when the deps step alone reaches the target, no container is removed.
  it('stops after the deps step when that alone frees enough', async() => {
    rig.world.freeBytes = 9 * GB;
    rig.reclaimBytes = 4 * GB;
    rig.world.add(agent('pa', 10 * MIN), PARKED).add(agent('pb', 20 * MIN), PARKED);

    await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toEqual([]);
    expect(rig.saver.calls).toEqual([]);
  });

  // risk: data loss under pressure — a failed push still blocks removal even on low disk.
  it('still refuses to remove an unsaved parked container on low disk', async() => {
    rig.world.freeBytes = 2 * GB;
    rig.world.add(agent('pa', 2 * MIN), PARKED);
    rig.saver.outcomes.set('pa', { ok: false, reason: 'app: push failed: network is unreachable', states: [] });

    await rig.pruner().runScheduledPass();

    expect(rig.saver.bundleMode.get('pa')).toBe(false);
    expect(rig.world.containers.has('pa')).toBe(true);
  });

  // risk: disk full vs data loss — a finished container on low disk whose push is impossible is bundled, then removed.
  it('finished container on low disk with an impossible push is removed only after its bundle is recorded', async() => {
    rig.world.freeBytes = 2 * GB;
    rig.world.add(agent('fb', 10 * MIN), FINISHED);
    rig.saver.outcomes.set('fb', { ok: true, repos: [], states: [], bundles: [bundleFor('fb', 'push failed: network is unreachable')] });

    await rig.pruner().runScheduledPass();

    expect(rig.saver.bundleMode.get('fb')).toBe(true);
    expect(rig.world.removed).toEqual(['fb']);
    expect((await rig.records.find(hashOf('fb')))?.bundles?.[0]).toMatchObject({ branch: 'agent/fb', pushFailure: 'push failed: network is unreachable' });
  });
});

describe('Untracked secret-like / oversized files', () => {
  // risk: data loss — every lifecycle removal treats excluded files as unsaved work, not only parked saves.
  it('asks the saver to fail on excluded files for every removal state', async() => {
    rig.world
      .add(agent('parked-excluded-option', 61 * MIN), PARKED)
      .add(agent('finished-excluded-option', 121 * MIN), FINISHED)
      .add(agent('stopped-excluded-option', 6 * MIN), STOPPED)
      .add(agent('failed-excluded-option', 6 * MIN), FAILED);

    await rig.pruner().runScheduledPass();

    for (const id of ['parked-excluded-option', 'finished-excluded-option', 'stopped-excluded-option', 'failed-excluded-option']) {
      expect(rig.saver.failOnExcluded.get(id)).toBe(true);
    }
  });

  // risk: data loss and secret leakage — a lying/injected saver cannot authorize deletion when it reports exclusions.
  it('keeps finished, stopped and failed containers when the saver returns ok with excluded files', async() => {
    const cases = [
      { id: 'finished-excluded', ageMs: 121 * MIN, state: FINISHED },
      { id: 'stopped-excluded', ageMs: 10 * MIN, state: STOPPED },
      { id: 'failed-excluded', ageMs: 10 * MIN, state: FAILED },
    ];
    const excluded = [
      { relativePath: 'app', file: '.env', reason: 'secret-like', content: 'synthetic-secret-content' },
      { relativePath: 'app', file: 'backup.bin', reason: 'larger than 1024 bytes', content: 'synthetic-oversized-content' },
    ] as unknown as AgentWorkspaceExcludedFile[];

    for (const { id, ageMs, state } of cases) {
      rig.world.add(agent(id, ageMs), state);
      rig.saver.outcomes.set(id, {
        ok: true,
        repos: [{ relativePath: 'app', remoteUrl: 'https://github.com/acme/app.git', branch: 'sulla/wip/x', head: 'a'.repeat(40) }],
        states: [],
        excluded,
      });
    }

    const result = await rig.pruner().runScheduledPass();

    expect(result.skippedCounts['save-failed']).toBe(cases.length);
    expect(rig.world.removed).toEqual([]);
    expect(rig.world.events.some(event => event.startsWith('record:') || event.startsWith('rm:'))).toBe(false);
    for (const { id } of cases) {
      expect(rig.world.containers.has(id)).toBe(true);
      expect(await rig.records.find(hashOf(id))).toBeNull();
      expect(rig.logs.matching(new RegExp(`Kept sulla-agent-${ id }-0-gen`))).toHaveLength(1);
    }
    const logged = rig.logs.lines.map(line => line.message).join('\n');
    expect(logged).not.toContain('synthetic-secret-content');
    expect(logged).not.toContain('synthetic-oversized-content');
    expect(logged).not.toContain('.env');
    expect(logged).not.toContain('backup.bin');
  });

  // risk: data loss — after an excluded-file save blocks removal, the subsequent orphan sweep must still see the retained container.
  it('does not sweep the retained workspace after an excluded-file save blocks container removal', async() => {
    const id = 'workspace-excluded';
    const hash = hashOf(id);
    rig.world.add(agent(id, 10 * MIN), STOPPED);
    rig.saver.outcomes.set(id, {
      ok: true,
      repos: [],
      states: [],
      excluded: [{ relativePath: 'app', file: '.env', reason: 'secret-like' }],
    });
    const removeWorkspace = vi.fn(async() => []);
    const workspaces = new AgentWorkspaceSweeper({
      directories: {
        list: vi.fn(async() => [{ hash, newestShallowMtimeMs: NOW - 8 * 24 * 60 * MIN, legacyRepoPresent: false, unsafe: false, gitState: null }]),
        readGitStates: vi.fn(async() => new Map()),
        remove: removeWorkspace,
      },
      references: rig.world,
      owners: new AgentWorkspaceOwnershipResolver({
        taskThreads: vi.fn(async() => []),
        existingJobIds: vi.fn(async() => new Set<string>()),
      }),
      policy: new AgentWorkspaceRetentionPolicy(24 * 60 * MIN),
      reporter: new AgentWorkspaceGitStateReporter(rig.logs),
      logger: rig.logs,
      now: () => NOW,
    });

    const result = await rig.pruner({}, workspaces).runScheduledPass();

    expect(result.skippedCounts['save-failed']).toBe(1);
    expect(rig.world.containers.has(id)).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(result.workspaces?.skippedCounts['container-references-workspace']).toBe(1);
    expect(removeWorkspace).not.toHaveBeenCalled();
  });
});

describe('C8 top-level chats are never removed', () => {
  // risk: data loss — a chat waiting on the human for days keeps its container on every path.
  it('never saves or removes a chat container, even 30 days idle and on low disk', async() => {
    rig.world.add(chat('c1', 30 * 24 * 60 * MIN));
    rig.world.freeBytes = 2 * GB;

    const result = await rig.pruner().runScheduledPass();

    expect(rig.world.containers.has('c1')).toBe(true);
    expect(rig.saver.calls).toEqual([]);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
  });
});

describe('B2 legacy timer/pressure path also saves first', () => {
  // risk: data loss — with the lifecycle timers off, the 90% pressure path still refuses to remove unsaved work.
  it('pressure path, dirty finished container, push fails -> the container still exists', async() => {
    rig.world.freeBytes = 3 * GB; // ~95% used
    rig.world.add(agent('lg', 10 * MIN), FINISHED);
    rig.saver.outcomes.set('lg', { ok: false, reason: 'app: push failed: remote rejected', states: [{ relativePath: 'app', branch: 'agent/lg', head: 'e'.repeat(40), dirtyFiles: 4, unpushedCommits: 0 }] });

    const result = await rig.pruner({ enabled: false }).runScheduledPass();

    expect(result.path).toBe('pressure');
    expect(rig.saver.calls).toEqual(['lg']);
    expect(rig.saver.bundleMode.get('lg')).toBe(true);
    expect(rig.world.containers.has('lg')).toBe(true);
    expect(result.skippedCounts['save-failed']).toBe(1);
  });
});

describe('Break-it: concurrency, restarts and manual docker rm', () => {
  // risk: double ownership — a launch holding the gate makes the removal skip that container this pass.
  it('skips a container whose workspace gate is held by a launch', async() => {
    rig.world.add(agent('g1', 2 * 60 * MIN), PARKED);
    let releaseLaunch!: () => void;
    const launch = rig.gate.runExclusive(hashOf('g1'), () => new Promise<void>(resolve => { releaseLaunch = resolve }), 'launch');

    const result = await rig.pruner().runScheduledPass();
    releaseLaunch();
    await launch;

    expect(rig.world.containers.has('g1')).toBe(true);
    expect(rig.saver.calls).toEqual([]);
    expect(result.skippedCounts['gate-held-by-launch']).toBe(1);
  });

  // risk: wake latency / wake races removal — a wake queued mid-save makes the removal abandon: container kept, no record, one log line.
  it('a wake queued during the save abandons the removal: the container is kept for the wake', async() => {
    rig.world.add(agent('w1', 2 * 60 * MIN), PARKED);
    let releaseSave!: () => void;
    rig.saver.hold = new Promise<void>(resolve => { releaseSave = resolve });
    const pass = rig.pruner().runScheduledPass();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(rig.gate.isHeld(hashOf('w1'))).toBe(true);

    const wake = rig.gate.runExclusive(hashOf('w1'), async() => ({
      containerExists: rig.world.containers.has('w1'),
      record: await rig.records.find(hashOf('w1')),
    }), 'launch');
    expect(rig.gate.hasWaiter(hashOf('w1'))).toBe(true);
    releaseSave();
    const result = await pass;
    const seen = await wake;

    expect(seen.containerExists).toBe(true);
    expect(seen.record).toBeNull();
    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['launch-waiting']).toBe(1);
    expect(rig.logs.matching(/a launch is waiting on its workspace after the save/)).toHaveLength(1);
    expect(rig.gate.hasWaiter(hashOf('w1'))).toBe(false);
  });

  // risk: wake latency — a launch that queues after the record is written still wins; docker rm never runs.
  it('a wake queued after the record write abandons the removal before docker rm', async() => {
    rig.world.add(agent('w2', 2 * 60 * MIN), PARKED);
    let wake: Promise<boolean> | undefined;
    const original = rig.records.write.bind(rig.records);
    rig.records.write = async record => {
      await original(record);
      wake = rig.gate.runExclusive(hashOf('w2'), async() => rig.world.containers.has('w2'), 'launch');
    };

    const result = await rig.pruner().runScheduledPass();

    expect(await wake).toBe(true);
    expect(rig.world.removed).toEqual([]);
    expect(result.skippedCounts['launch-waiting']).toBe(1);
    expect(rig.logs.matching(/after writing its record/)).toHaveLength(1);
  });

  // risk: crash on external change — a parked container removed by hand (docker rm) mid-pass is skipped, not a crash.
  it('survives a manual docker rm between listing and removal', async() => {
    rig.world.add(agent('m1', 2 * 60 * MIN), PARKED).add(agent('m2', 2 * 60 * MIN), PARKED);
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

  // risk: inconsistent state — app restart after the record but before docker rm is finished cleanly by the next pass.
  it('is idempotent across an app restart mid-removal', async() => {
    rig.world.add(agent('r1', 2 * 60 * MIN), PARKED);
    rig.world.failRemoveOnce.add('r1');

    await rig.pruner().runScheduledPass();
    expect(rig.world.containers.has('r1')).toBe(true);
    expect(await rig.records.find(hashOf('r1'))).not.toBeNull();

    await rig.pruner().runScheduledPass();
    expect(rig.world.removed).toEqual(['r1']);
    expect(rig.saver.calls).toEqual(['r1', 'r1']);
  });

  // risk: VM overload — 20 parked agents on low disk: one save at a time, one pass at a time.
  it('20 parked at once with low disk: bounded concurrency and a single-flight pass', async() => {
    for (let index = 0; index < 20; index++) rig.world.add(agent(`x${ String(index).padStart(2, '0') }`, (90 + index) * MIN, { sizeRwBytes: GB / 4 }), PARKED);
    rig.world.freeBytes = 5 * GB;
    rig.reclaimBytes = 0;
    const pruner = rig.pruner();

    const [first, second] = await Promise.all([pruner.runScheduledPass(), pruner.runScheduledPass()]);

    expect([first.status, second.status].sort()).toEqual(['completed', 'skipped-concurrent']);
    expect(rig.saver.maxInFlight).toBe(1);
    expect(rig.world.removed).toHaveLength(20);
    expect(rig.world.removed[0]).toBe('x19');
  });

  // risk: VM overload — on the timer path at most two saves run at once.
  it('timer path caps saves in flight at the configured concurrency', async() => {
    for (let index = 0; index < 8; index++) rig.world.add(agent(`t${ index }`, 2 * 60 * MIN), PARKED);

    await rig.pruner().runScheduledPass();

    expect(rig.world.removed).toHaveLength(8);
    expect(rig.saver.maxInFlight).toBe(2);
  });
});

describe('D3 Story C ports', () => {
  // risk: wake/removal race — C's launcher drives the same gate through its port; a removal must skip while it is held.
  it('the record store and the gate work through Story C\'s SavedWorkspaceLookup and AgentWorkspaceRemovalGatePort', async() => {
    const lookup: SavedWorkspaceLookup = rig.records;
    const port: AgentWorkspaceRemovalGatePort = rig.gate;
    await rig.records.write({ persistenceHash: hashOf('d3'), kind: 'delegated', repos: [], savedAt: new Date(NOW).toISOString(), reason: 'stopped', bundles: [bundleFor('d3', 'no origin remote')] });

    expect((await lookup.find(hashOf('d3')))?.reason).toBe('stopped');
    let release!: () => void;
    const held = port.runExclusive(hashOf('w1'), () => new Promise<void>(resolve => { release = resolve }));
    expect(port.isHeld(hashOf('w1'))).toBe(true);
    rig.world.add(agent('w1', 30 * MIN), STOPPED);
    const result = await rig.pruner().runScheduledPass();
    expect(result.skippedCounts['gate-held-by-launch']).toBe(1);
    release();
    await held;
    expect(port.isHeld(hashOf('w1'))).toBe(false);
    await lookup.markRestored(hashOf('d3'));
    expect(await lookup.find(hashOf('d3'))).toBeNull();
  });
});

describe('Saved workspace record store', () => {
  // risk: wake re-clone — Story C finds the record by hash, and markRestored stops it being found again.
  it('find returns the record until markRestored; invalid hashes are refused', async() => {
    await rig.records.write({ persistenceHash: hashOf('z1'), kind: 'delegated', repos: [], savedAt: new Date(NOW).toISOString(), reason: 'parked' });

    expect(await rig.records.find(hashOf('z1'))).toMatchObject({ reason: 'parked' });
    await rig.records.markRestored(hashOf('z1'));
    expect(await rig.records.find(hashOf('z1'))).toBeNull();
    expect(await rig.records.find('../etc/passwd')).toBeNull();
    await expect(rig.records.write({ persistenceHash: '../x', kind: 'delegated', repos: [], savedAt: 'x', reason: 'parked' })).rejects.toThrow();
  });
});
