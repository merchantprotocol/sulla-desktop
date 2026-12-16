// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Exited agent containers are cleaned up: every spawn or wake creates a new
// sulla-agent-<job>-<task>-<gen> container, and the replaced generations used
// to stay forever and fill the VM data disk. A full lifecycle pass (real
// pruner, policy, supersession index and gated remover) over a fake Docker:
// superseded generations and terminal jobs past a short grace are removed;
// running containers, running jobs and non-agent containers are kept; disk
// pressure (85% used) removes the oldest parked containers first.

import { beforeEach, describe, expect, it } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type { AgentContainerInventoryPort } from '@pkg/main/agentContainerPrune/AgentContainerInventory';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import type { AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';
import { AgentContainerPruneConfig } from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import { AgentContainerPruner } from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import type { AgentContainerInventoryItem, AgentContainerJobState, DiskUsageSnapshot } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { AgentContainerRemover } from '@pkg/main/agentContainerPrune/AgentContainerRemover';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const GB = 1024 ** 3;
const TOTAL = 100 * GB;
const RUNNING: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'running' };
const PARKED: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'parked' };
const COMPLETED: AgentContainerJobState = { status: 'found', jobStatus: 'completed', taskStatus: 'completed' };
const FAILED: AgentContainerJobState = { status: 'found', jobStatus: 'failed', taskStatus: 'error' };
const STOPPED: AgentContainerJobState = { status: 'found', jobStatus: 'stopped', taskStatus: 'stopped' };
const SETTINGS: AgentContainerLifecycleSettings = {
  enabled:                   true,
  idleRetentionMs:           24 * HOUR,
  lowDiskTriggerFreeBytes:   10 * GB,
  lowDiskTargetFreeBytes:    15 * GB,
  terminalGraceMs:           15 * MIN,
  supersededGraceMs:         10 * MIN,
  lowDiskTriggerUsedPercent: 85,
};

/** One generation of an agent container, exited `idleMs` ago unless overridden. */
function generation(id: string, jobId: string, idleMs: number, overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
  const hash = jobId.replace(/[^a-f0-9]/g, 'a').padEnd(32, '0').slice(0, 32);
  return {
    id,
    name:   `sulla-agent-${ jobId }-0-${ id }`,
    labels: {
      'com.sulla.workload':    'agent', 'com.sulla.job-id': jobId, 'com.sulla.task-index': '0',
      'com.sulla.thread-id':   `thread-${ jobId }`, 'com.sulla.launch-kind': 'delegated',
      'com.sulla.persistence-hash': hash,
    },
    running:         false,
    status:          'exited',
    finishedAtMs:    NOW - idleMs,
    createdAtMs:     NOW - idleMs - MIN,
    startedAt:       new Date(NOW - idleMs - MIN).toISOString(),
    finishedAt:      new Date(NOW - idleMs).toISOString(),
    sizeRwBytes:     GB,
    persistenceHash: hash,
    ...overrides,
  };
}

function live(id: string, jobId: string, createdAgoMs: number): AgentContainerInventoryItem {
  return generation(id, jobId, 0, { running: true, status: 'running', finishedAtMs: null, finishedAt: null, createdAtMs: NOW - createdAgoMs });
}

/** Docker stand-in: removing a container frees its writable layer on the VM disk. */
class FakeDocker implements AgentContainerInventoryPort {
  readonly containers = new Map<string, AgentContainerInventoryItem>();
  readonly jobs = new Map<string, AgentContainerJobState>();
  readonly removed: string[] = [];
  freeBytes = 60 * GB;

  add(container: AgentContainerInventoryItem, state?: AgentContainerJobState): this {
    this.containers.set(container.id, container);
    if (state) this.jobs.set(container.labels['com.sulla.job-id'], state);
    return this;
  }

  async listAgentContainers(): Promise<AgentContainerInventoryItem[]> {
    return [...this.containers.values()].filter(item => item.labels['com.sulla.workload'] === 'agent').map(item => ({ ...item }));
  }

  async inspect(id: string): Promise<AgentContainerInventoryItem> {
    const found = this.containers.get(id);
    if (!found) throw new Error(`No such container: ${ id }`);
    return { ...found };
  }

  async removeStopped(id: string): Promise<void> {
    const found = this.containers.get(id);
    if (!found) throw new Error(`No such container: ${ id }`);
    if (found.running) throw new Error(`cannot remove running container ${ id }`);
    this.containers.delete(id);
    this.removed.push(id);
    this.freeBytes += found.sizeRwBytes ?? 0;
  }

  snapshot(): DiskUsageSnapshot {
    const reading = { ok: true as const, reading: { usedPercent: 100 * (1 - this.freeBytes / TOTAL), totalBytes: TOTAL, freeBytes: this.freeBytes } };
    return { vmData: reading, dockerRoot: reading, macData: { ok: true, reading: { usedPercent: 40, totalBytes: TOTAL, freeBytes: 60 * GB } } };
  }
}

const silent = { info: () => {}, warn: () => {}, error: () => {} };

function pruner(docker: FakeDocker, settings: AgentContainerLifecycleSettings = SETTINGS): AgentContainerPruner {
  const remover = new AgentContainerRemover({ inventory: docker, gate: new AgentWorkspaceRemovalGate(), logger: silent });
  let held = false;
  return new AgentContainerPruner({
    inventory: docker,
    jobs:      { getTaskState: async jobId => docker.jobs.get(jobId) ?? { status: 'unknown' } },
    policy:    new AgentContainerPruneEligibilityPolicy(settings.idleRetentionMs),
    usage:     { read: async() => docker.snapshot() },
    results:   { read: async() => undefined, save: async() => {} },
    lock:      { tryAcquire: async() => (held ? false : (held = true)), release: async() => { held = false } },
    logger:    silent,
    config:    new AgentContainerPruneConfig(settings.idleRetentionMs, 90),
    now:       () => NOW,
    lifecycle: { settings, policy: new AgentContainerLifecyclePolicy(settings), remover, concurrency: 2 },
  });
}

let docker: FakeDocker;
beforeEach(() => { docker = new FakeDocker() });

describe('superseded generations are removed', () => {
  // risk: disk full — an older generation replaced by a newer running one is never resumed and must go, even though its job is running.
  it('removes the exited generations of a running job and keeps the live one', async() => {
    docker
      .add(generation('g1', 'agent-job-1', 3 * HOUR))
      .add(generation('g2', 'agent-job-1', 2 * HOUR))
      .add(live('g3', 'agent-job-1', HOUR), RUNNING);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed.sort()).toEqual(['g1', 'g2']);
    expect(docker.containers.has('g3')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['superseded', 'superseded']);
  });

  // risk: disk full — a chat thread wakes into a new generation each time; old chat generations go, the newest chat container stays (C8).
  it('removes replaced chat generations but never the newest chat container', async() => {
    docker
      .add(generation('c1', 'chat-thread_1', 5 * HOUR))
      .add(generation('c2', 'chat-thread_1', 30 * MIN));

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual(['c1']);
    expect(docker.containers.has('c2')).toBe(true);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
  });

  // risk: data loss — a replacement that never started (created) or a generation still in its grace does not unseat the resumable one.
  it('keeps a generation whose replacement never started, and one inside the superseded grace', async() => {
    docker
      .add(generation('p1', 'agent-job-2', 2 * HOUR), PARKED)
      .add(generation('p2', 'agent-job-2', 0, { status: 'created', startedAt: '0001-01-01T00:00:00Z', createdAtMs: NOW - MIN, finishedAtMs: NOW - MIN }))
      .add(generation('q1', 'agent-job-3', 5 * MIN))
      .add(live('q2', 'agent-job-3', MIN), RUNNING);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['superseded-grace-not-met']).toBe(1);
  });
});

describe('terminal jobs are removed after a short grace', () => {
  // risk: disk full — completed, failed and stopped jobs never wake again; their containers go after 15 min, not 24 h.
  it.each([['completed', COMPLETED], ['failed', FAILED], ['stopped', STOPPED]] as const)(
    'removes a %s job container idle 16 min and keeps one idle 5 min', async(_label, state) => {
      docker.add(generation('old', 'agent-job-old', 16 * MIN), state).add(generation('young', 'agent-job-young', 5 * MIN), state);

      await pruner(docker).runScheduledPass();

      expect(docker.removed).toEqual(['old']);
      expect(docker.containers.has('young')).toBe(true);
    });

  // risk: data loss — a parked task can still wake into its retained workspace, so it keeps the full idle retention on the timer.
  it('keeps a parked container idle 2 h when the disk is fine', async() => {
    docker.add(generation('pk', 'agent-job-pk', 2 * HOUR), PARKED);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['parked-timer-not-met']).toBe(1);
  });
});

describe('never removed', () => {
  // risk: data loss — a running container and the only container of a running job are kept even on a full disk.
  it('keeps a running container and the exited container of a running job, even at 97% used', async() => {
    docker.freeBytes = 3 * GB;
    docker.add(live('run', 'agent-job-run', HOUR), RUNNING).add(generation('solo', 'agent-job-solo', 30 * HOUR), RUNNING);

    const result = await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(result.skippedCounts['container-running']).toBe(1);
    expect(result.skippedCounts['task-not-terminal']).toBe(1);
  });

  // risk: deleting someone else's container — no agent label or no sulla-agent- name is never touched, even superseded-looking.
  it('keeps containers without the agent label or the sulla-agent- name', async() => {
    docker.freeBytes = 3 * GB;
    const base = generation('x1', 'agent-job-x', 30 * HOUR);
    docker
      .add({ ...base, id: 'nolabel', labels: { ...base.labels, 'com.sulla.workload': 'service' } }, COMPLETED)
      .add({ ...base, id: 'badname', name: 'sulla_postgres' }, COMPLETED)
      .add(live('x2', 'agent-job-x', MIN));

    await pruner(docker).runScheduledPass();

    expect(docker.removed).toEqual([]);
    expect(docker.containers.has('nolabel')).toBe(true);
    expect(docker.containers.has('badname')).toBe(true);
  });
});

describe('disk pressure removes the oldest parked containers first', () => {
  // risk: disk full — at 88% used (still 12 GB free, above the 10 GB trigger) parked containers go oldest first until under 85%.
  it('enters low-disk mode at 85% used and stops once usage is back under it', async() => {
    docker.freeBytes = 12 * GB;
    docker
      .add(generation('pa', 'agent-job-pa', 1 * HOUR, { sizeRwBytes: 2 * GB }), PARKED)
      .add(generation('pb', 'agent-job-pb', 3 * HOUR, { sizeRwBytes: 2 * GB }), PARKED)
      .add(generation('pc', 'agent-job-pc', 2 * HOUR, { sizeRwBytes: 2 * GB }), PARKED);
    docker.jobs.set('agent-job-pa', PARKED).set('agent-job-pb', PARKED).set('agent-job-pc', PARKED);

    const result = await pruner(docker).runScheduledPass();

    // 88% -> pb (3 h) 86% -> pc (2 h) 84% < 85%: stop before pa.
    expect(docker.removed).toEqual(['pb', 'pc']);
    expect(docker.containers.has('pa')).toBe(true);
    expect(result.removed.map(item => item.reason)).toEqual(['low-disk', 'low-disk']);
  });

  // risk: disk full — without a used-percent trigger the same 88% disk removes nothing parked (the old gap).
  it('leaves parked containers alone at 88% used when no percent trigger is configured', async() => {
    docker.freeBytes = 12 * GB;
    docker.add(generation('pa', 'agent-job-pa', 3 * HOUR), PARKED);

    await pruner(docker, { ...SETTINGS, lowDiskTriggerUsedPercent: undefined }).runScheduledPass();

    expect(docker.removed).toEqual([]);
  });
});
