// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerInventory, type AgentContainerInventoryPort } from '@pkg/main/agentContainerPrune/AgentContainerInventory';
import { AgentContainerPruneConfig, DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS } from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import { AgentContainerDiskUsageProbe } from '@pkg/main/agentContainerPrune/AgentContainerPruneDiskUsageProbe';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import { AgentContainerRemover } from '@pkg/main/agentContainerPrune/AgentContainerRemover';
import { DurableAgentContainerJobRegistry } from '@pkg/main/agentContainerPrune/AgentContainerPrunePersistence';
import {
  AgentContainerPruner,
  type AgentContainerLifecycleDependencies,
  type AgentContainerPruneLogger,
} from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import type { AgentContainerRecoveryBackupRetentionPort } from '@pkg/main/agentContainerPrune/AgentContainerRecoveryBackupRetention';
import { AgentContainerPruneScheduler } from '@pkg/main/agentContainerPrune/AgentContainerPruneScheduler';
import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type {
  AgentContainerInventoryItem,
  AgentContainerJobState,
  AgentContainerPruneLastResult,
  DiskUsageProbeOutcome,
  DiskUsageSnapshot,
} from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import type { VmDataDiskTrimmerPort } from '@pkg/main/agentContainerPrune/VmDataDiskTrimmer';
import type { AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';

const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const HOUR = 60 * 60 * 1_000;
const RETENTION = 24 * HOUR;
const TERMINAL: AgentContainerJobState = { status: 'found', jobStatus: 'completed', taskStatus: 'completed' };
const ACTIVE: AgentContainerJobState = { status: 'found', jobStatus: 'running', taskStatus: 'running' };
const UNKNOWN_JOB: AgentContainerJobState = { status: 'unknown' };

function container(overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
  return {
    id: '0123456789abcdef',
    name: 'sulla-agent-job-1-0',
    labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0', 'com.sulla.persistence-hash': 'a'.repeat(32) },
    running: false,
    status: 'exited',
    finishedAtMs: NOW - RETENTION,
    createdAtMs: NOW - RETENTION,
    startedAt: '2026-12-09T00:00:00.000Z',
    sizeRwBytes: 12_000,
    persistenceHash: 'a'.repeat(32),
    ...overrides,
  };
}

function chatContainer(overrides: Partial<AgentContainerInventoryItem> = {}): AgentContainerInventoryItem {
  return container({
    name: 'sulla-agent-chat-thread-1',
    labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': 'chat-thread-1' },
    ...overrides,
  });
}

function usage(usedPercent: number): DiskUsageProbeOutcome {
  const totalBytes = 1_000;

  return { ok: true, reading: { usedPercent, totalBytes, freeBytes: (100 - usedPercent) * 10 } };
}

function snapshot(usedPercent: number): DiskUsageSnapshot {
  const reading = usage(usedPercent);

  return { vmData: reading, dockerRoot: reading, macData: reading };
}

function unavailableSnapshot(message = 'df unavailable'): DiskUsageSnapshot {
  const failure = { ok: false as const, error: message };

  return { vmData: failure, dockerRoot: failure, macData: failure };
}

function nonsenseSnapshot(): DiskUsageSnapshot {
  return {
    vmData: { ok: true, reading: { usedPercent: Number.NaN, totalBytes: 1_000, freeBytes: 0 } },
    dockerRoot: usage(95),
    macData: usage(95),
  };
}

class InventoryHarness implements AgentContainerInventoryPort {
  readonly removed: string[] = [];
  private readonly reinspection = new Map<string, AgentContainerInventoryItem[]>();

  constructor(private readonly initial: AgentContainerInventoryItem[]) {}

  listAgentContainers(): Promise<AgentContainerInventoryItem[]> {
    return Promise.resolve(this.initial);
  }

  inspect(id: string): Promise<AgentContainerInventoryItem> {
    const queued = this.reinspection.get(id);
    const next = queued?.shift() ?? this.initial.find(item => item.id === id);
    if (!next) return Promise.reject(new Error('container disappeared'));

    return Promise.resolve(next);
  }

  removeStopped(id: string): Promise<void> {
    this.removed.push(id);
    return Promise.resolve();
  }

  changeOnReinspection(id: string, next: AgentContainerInventoryItem): void {
    this.reinspection.set(id, [next]);
  }
}

class UsageHarness {
  constructor(private readonly readings: DiskUsageSnapshot[]) {}

  read = vi.fn(async(): Promise<DiskUsageSnapshot> => this.readings.shift() ?? snapshot(0));
}

class LockHarness {
  tryAcquire = vi.fn(async() => true);
  release = vi.fn(async() => {});
}

function loggerHarness() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  } satisfies AgentContainerPruneLogger;
}

function makePruner(input: {
  containers?: AgentContainerInventoryItem[];
  job?: AgentContainerJobState | undefined;
  jobLookup?: (jobId: string, taskIndex: number) => Promise<AgentContainerJobState>;
  readings?: DiskUsageSnapshot[];
  usageRead?: (simulateUsagePercent?: number) => Promise<DiskUsageSnapshot>;
  inventory?: InventoryHarness;
  recoveryBackupRetention?: AgentContainerRecoveryBackupRetentionPort;
  diskTrimmer?: VmDataDiskTrimmerPort;
  lifecycle?: AgentContainerLifecycleDependencies;
} = {}) {
  const inventory = input.inventory ?? new InventoryHarness(input.containers ?? []);
  const usageHarness = new UsageHarness(input.readings ?? [snapshot(50), snapshot(50)]);
  const logger = loggerHarness();
  const results = { save: vi.fn(async(_result: AgentContainerPruneLastResult) => {}), read: vi.fn(async() => undefined) };
  const lock = new LockHarness();
  const job = input.job ?? TERMINAL;
  const pruner = new AgentContainerPruner({
    inventory,
    jobs: { getTaskState: input.jobLookup ?? (async() => job) },
    policy: new AgentContainerPruneEligibilityPolicy(RETENTION),
    usage: input.usageRead ? { read: input.usageRead } : usageHarness,
    results,
    lock,
    logger,
    config: new AgentContainerPruneConfig(RETENTION, 90),
    recoveryBackupRetention: input.recoveryBackupRetention,
    diskTrimmer: input.diskTrimmer,
    lifecycle: input.lifecycle,
    // These specs cover prune order and eligibility, not git; every container is clean.
    gitSafety: { check: async() => ({ safe: true as const }) },
    now: () => NOW,
  });

  return { pruner, inventory, usageHarness, logger, results, lock };
}

describe('AgentContainerPruneEligibilityPolicy', () => {
  const policy = new AgentContainerPruneEligibilityPolicy();

  // risk: data loss — a live worker may be pushing or committing even when disk pressure is high.
  it('never prunes a running container', () => {
    const decision = policy.assess(container({ running: true, status: 'running' }), TERMINAL, NOW, 'pressure');

    expect(decision).toMatchObject({ eligible: false, reason: 'container-running' });
  });

  // risk: restart recovery — queued, running, parked, or resuming durable work must retain its workspace.
  it.each(['queued', 'running', 'resuming', 'blocked', 'lost'])('keeps a container whose job is %s', jobStatus => {
    const decision = policy.assess(container(), { status: 'found', jobStatus, taskStatus: 'completed' }, NOW, 'pressure');

    expect(decision).toMatchObject({ eligible: false, reason: 'job-not-terminal' });
  });

  // Story: A parked or waiting job's container is never eligible, on the timer or under pressure
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047), S5
  // Catches: the parked/waiting exemption disappearing so a job that will wake loses its workspace
  it.each([
    ['parked job', { jobStatus: 'parked', taskStatus: 'completed' }],
    ['waiting job', { jobStatus: 'waiting', taskStatus: 'completed' }],
    ['parked task of a completed job', { jobStatus: 'completed', taskStatus: 'parked' }],
    ['waiting task of a completed job', { jobStatus: 'completed', taskStatus: 'waiting' }],
  ])('keeps the container of a %s', (_label, state) => {
    for (const path of ['timer', 'pressure'] as const) {
      expect(policy.assess(container(), { status: 'found', ...state }, NOW, path)).toMatchObject({ eligible: false, reason: 'job-parked' });
    }
  });

  // risk: data loss — only explicitly terminal job states may authorize delegated-container cleanup.
  it.each(['completed', 'failed', 'stopped', 'cancelled', 'canceled'])('accepts terminal job rollup %s with a terminal task', jobStatus => {
    expect(policy.assess(container(), { status: 'found', jobStatus, taskStatus: 'completed' }, NOW, 'pressure'))
      .toMatchObject({ eligible: true, reason: 'eligible' });
  });

  // risk: data loss — blocked and lost tasks may still be resumed, so only terminal task states authorize cleanup.
  it.each(['completed', 'error', 'failed', 'stopped', 'cancelled', 'canceled'])('accepts terminal task state %s with a completed job', taskStatus => {
    expect(policy.assess(container(), { status: 'found', jobStatus: 'completed', taskStatus }, NOW, 'pressure'))
      .toMatchObject({ eligible: true, reason: 'eligible' });
  });

  // risk: service data loss — fixed Sulla service containers and compose-owned services are outside the prune authority.
  it.each([
    'sulla_postgres', 'sulla_redis', 'sulla_accounts', 'sulla_vault', 'sulla_workflow_manager', 'sulla_relay',
    'sulla_tools', 'sulla_files', 'sulla_files_fuse', 'sulla_threat_proxy', 'sulla-host-relay',
  ])('protects the exact service name %s even with an agent label', name => {
    const decision = policy.assess(container({ name }), TERMINAL, NOW, 'pressure');

    expect(decision).toMatchObject({ eligible: false, reason: 'protected-container' });
  });

  // risk: service data loss — any compose project named sulla remains protected even if its workload label is forged.
  it('protects every compose-labelled Sulla container', () => {
    const decision = policy.assess(container({ labels: {
      'com.sulla.workload': 'agent', 'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0',
      'com.docker.compose.project': 'sulla',
    } }), TERMINAL, NOW, 'pressure');

    expect(decision).toMatchObject({ eligible: false, reason: 'protected-container' });
  });

  // risk: data loss — the default six-hour terminal grace includes its exact boundary and never prunes early.
  it('uses an inclusive six-hour terminal boundary', () => {
    expect(policy.assess(container({ finishedAtMs: NOW - DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS }), TERMINAL, NOW, 'timer').eligible).toBe(true);
    expect(policy.assess(container({ finishedAtMs: NOW - DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS + 1 }), TERMINAL, NOW, 'timer'))
      .toMatchObject({ eligible: false, reason: 'finished-grace-not-met' });
  });

  // risk: data loss — disk pressure shortens the grace to one hour, never to zero.
  it('uses a one-hour pressure grace while preserving six hours on the timer path', () => {
    const twoHoursAgo = container({ finishedAtMs: NOW - 2 * HOUR });
    const justUnderOneHour = container({ finishedAtMs: NOW - HOUR + 1 });

    expect(policy.assess(twoHoursAgo, TERMINAL, NOW, 'timer')).toMatchObject({ eligible: false, reason: 'finished-grace-not-met' });
    expect(policy.assess(twoHoursAgo, TERMINAL, NOW, 'pressure')).toMatchObject({ eligible: true });
    expect(policy.assess(justUnderOneHour, TERMINAL, NOW, 'pressure')).toMatchObject({ eligible: false, reason: 'low-disk-grace-not-met' });
  });

  // risk: data loss — missing or unrecognized durable state cannot authorize a container deletion.
  it('does not prune when durable job state is unknown', () => {
    const younger = container({ finishedAtMs: NOW - 60 * 60 * 1_000 });

    expect(policy.assess(younger, UNKNOWN_JOB, NOW, 'pressure'))
      .toMatchObject({ eligible: false, reason: 'job-state-unknown' });
    expect(policy.assess(container(), UNKNOWN_JOB, NOW, 'timer'))
      .toMatchObject({ eligible: false, reason: 'job-state-unknown' });
    expect(policy.assess(younger, { status: 'found', jobStatus: 'completed', taskStatus: 'unknown' }, NOW, 'pressure'))
      .toMatchObject({ eligible: false, reason: 'task-not-terminal' });
  });

  // risk: data loss — a missing registry row does not prove termination at any age or pressure.
  it('never prunes a container with a missing job record', () => {
    const missingJob: AgentContainerJobState = { status: 'missing-job' };
    const old = container({ finishedAtMs: NOW - RETENTION - 1 });
    const boundary = container({ finishedAtMs: NOW - RETENTION });
    const young = container({ finishedAtMs: NOW - 60 * 60 * 1_000 });

    for (const item of [old, boundary, young]) {
      expect(policy.assess(item, missingJob, NOW, 'timer')).toMatchObject({ eligible: false, reason: 'job-state-unknown' });
      expect(policy.assess(item, missingJob, NOW, 'pressure')).toMatchObject({ eligible: false, reason: 'job-state-unknown' });
    }
  });

  // risk: retention correctness — a missing Postgres row is different from a failed/unknown state lookup.
  it('distinguishes a deleted job row from a missing task in an existing row', async() => {
    const jobs = {
      job: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ status: 'completed', tasks: [] }),
    };
    const registry = new DurableAgentContainerJobRegistry(jobs as any);

    await expect(registry.getTaskState('deleted-job', 0)).resolves.toEqual({ status: 'missing-job' });
    await expect(registry.getTaskState('present-job', 0)).resolves.toEqual({ status: 'unknown' });
  });

  // risk: data loss — lost is not in the terminal-state contract and can still be resumed.
  it('keeps a durable lost task', () => {
    expect(policy.assess(container(), { status: 'found', jobStatus: 'completed', taskStatus: 'lost' }, NOW, 'pressure'))
      .toMatchObject({ eligible: false, reason: 'task-not-terminal' });
  });

  // risk: data loss — a stopped container without a persistence hash cannot share the relaunch gate.
  it('keeps a container whose persistence hash is missing', () => {
    expect(policy.assess(container({ persistenceHash: undefined }), TERMINAL, NOW, 'pressure'))
      .toMatchObject({ eligible: false, reason: 'persistence-hash-missing' });
  });

  // risk: startup race — a never-started Docker container has not completed a task and cannot be reaped.
  it('keeps an old never-started container', () => {
    expect(policy.assess(container({ status: 'created' }), TERMINAL, NOW, 'pressure'))
      .toMatchObject({ eligible: false, reason: 'container-state-not-prunable' });
  });

  // risk: recovery data loss — a returned-blocked task gets recovery grace, not the shorter completed grace.
  it('keeps a returned-blocked task inside recovery grace and reaps it afterwards', () => {
    const recoveryPolicy = new AgentContainerPruneEligibilityPolicy(RETENTION, undefined, HOUR, 4 * HOUR);
    const withinGrace = container({ finishedAtMs: NOW - 2 * HOUR });
    const pastGrace = container({ finishedAtMs: NOW - 5 * HOUR });
    const returnedBlocked = { status: 'found' as const, jobStatus: 'completed', taskStatus: 'blocked' };

    expect(recoveryPolicy.assess(withinGrace, returnedBlocked, NOW, 'timer'))
      .toMatchObject({ eligible: false, reason: 'finished-grace-not-met' });
    expect(recoveryPolicy.assess(pastGrace, returnedBlocked, NOW, 'timer'))
      .toMatchObject({ eligible: true, reason: 'eligible' });
  });

  // risk: recovery data loss — a returned-blocked task stays pinned while its job can still wake or run.
  it.each([
    ['parked', 'parked', 'job-parked'],
    ['running', 'running', 'job-not-terminal'],
  ] as const)('keeps a blocked task when the job is %s', (_label, jobStatus, reason) => {
    expect(policy.assess(container({ finishedAtMs: NOW - 30 * RETENTION }), {
      status: 'found', jobStatus, taskStatus: 'blocked',
    }, NOW, 'timer')).toMatchObject({ eligible: false, reason });
  });

  // risk: data loss — failed is an explicitly terminal task state and may be cleaned after its grace.
  it('accepts a failed task as terminal', () => {
    expect(policy.assess(container(), { status: 'found', jobStatus: 'completed', taskStatus: 'failed' }, NOW, 'pressure'))
      .toMatchObject({ eligible: true, reason: 'eligible' });
  });

  // risk: data loss — a lost job rollup alone is not one of the terminal job states.
  it('does not treat a lost job rollup as terminal', () => {
    expect(policy.assess(container(), { status: 'found', jobStatus: 'lost', taskStatus: 'completed' }, NOW, 'pressure'))
      .toMatchObject({ eligible: false, reason: 'job-not-terminal' });
  });

  // risk: data loss — C8: a top-level chat container is never removed, on the timer or under disk pressure.
  it('C8 never makes an exited top-level chat container eligible, on either path', () => {
    for (const path of ['timer', 'pressure'] as const) {
      expect(policy.assess(chatContainer({ finishedAtMs: NOW - 30 * RETENTION }), { status: 'chat-lifecycle', threadActive: false }, NOW, path))
        .toMatchObject({ eligible: false, reason: 'chat-never-removed', jobId: 'chat-thread-1' });
    }
  });
});

describe('AgentContainerInventory', () => {
  // risk: service data loss — Docker inventory must be positively filtered and inspected in one batch.
  it('uses a positive agent-label filter, then one batch docker inspect --size', async() => {
    const docker = { run: vi.fn()
      .mockResolvedValueOnce('id-a\nid-b\n')
      .mockResolvedValueOnce(JSON.stringify([
        { Id: 'id-a', Name: '/sulla-agent-a-0', Config: { Labels: { 'com.sulla.workload': 'agent' } }, State: { Running: false, Status: 'exited', FinishedAt: '2026-12-09T00:00:00.000Z' }, Created: '2026-12-08T00:00:00.000Z', SizeRw: 5 },
        { Id: 'id-b', Name: '/sulla-agent-b-0', Config: { Labels: { 'com.sulla.workload': 'agent' } }, State: { Running: false, Status: 'dead', FinishedAt: '2026-12-09T00:00:00.000Z' }, Created: '2026-12-08T00:00:00.000Z', SizeRw: 10 },
      ])),
    };
    const inventory = new AgentContainerInventory(docker);

    await inventory.listAgentContainers();

    expect(docker.run).toHaveBeenNthCalledWith(1, ['ps', '-a', '--filter', 'label=com.sulla.workload=agent', '--format', '{{.ID}}']);
    expect(docker.run).toHaveBeenNthCalledWith(2, ['inspect', '--size', 'id-a', 'id-b']);
  });

  // risk: named-volume data loss — deletion must be limited to this stopped container and its anonymous volumes.
  it('removes only the selected container with docker rm -v and never forces removal', async() => {
    const docker = { run: vi.fn(async() => '') };
    const inventory = new AgentContainerInventory(docker);

    await inventory.removeStopped('container-id');

    expect(docker.run).toHaveBeenCalledTimes(1);
    expect(docker.run).toHaveBeenCalledWith(['rm', '-v', 'container-id']);
  });
});

describe('AgentContainerPruner protected-container boundary', () => {
  const protectedNames = [
    'sulla_postgres', 'sulla_redis', 'sulla_accounts', 'sulla_vault', 'sulla_workflow_manager', 'sulla_relay',
    'sulla_tools', 'sulla_files', 'sulla_files_fuse', 'sulla_threat_proxy', 'sulla-host-relay',
  ];
  const protectedCases = [
    ...protectedNames.flatMap(name => ['timer', 'pressure'].map(path => ({ name, path, composeLabel: false }))),
    ...['timer', 'pressure'].map(path => ({ name: 'sulla-agent-compose-worker', path, composeLabel: true })),
  ];

  // risk: service/workspace data loss — protected identities must never reach rm or any Docker prune command.
  it.each(protectedCases)('never removes $name on the $path path with real removal enabled', async({ name, path, composeLabel }) => {
    const id = 'protected-agent-container';
    const finishedAt = new Date(NOW - RETENTION - 1).toISOString();
    const labels = {
      'com.sulla.workload': 'agent',
      'com.sulla.job-id': 'job-1',
      'com.sulla.task-index': '0',
      ...(composeLabel ? { 'com.docker.compose.project': 'sulla' } : {}),
    };
    const inspect = {
      Id: id,
      Name: `/${ name }`,
      Config: { Labels: labels },
      State: { Running: false, Status: 'exited', FinishedAt: finishedAt },
      Created: finishedAt,
      SizeRw: 12_000,
    };
    const dockerCommands: string[][] = [];
    const docker = {
      run: vi.fn(async(argv: string[]) => {
        dockerCommands.push([...argv]);
        if (argv[0] === 'ps') return `${ id }\n`;
        if (argv[0] === 'inspect') return JSON.stringify([inspect]);

        return '';
      }),
    };
    const inventory = new AgentContainerInventory(docker);
    const removeStopped = vi.spyOn(inventory, 'removeStopped');
    const logger = loggerHarness();
    const lock = new LockHarness();
    const results = { save: vi.fn(async(_result: AgentContainerPruneLastResult) => {}), read: vi.fn(async() => undefined) };
    const usageHarness = new UsageHarness(path === 'pressure' ? [snapshot(95), snapshot(95)] : [snapshot(50), snapshot(50)]);
    const pruner = new AgentContainerPruner({
      inventory,
      jobs: { getTaskState: async() => TERMINAL },
      policy: new AgentContainerPruneEligibilityPolicy(RETENTION),
      usage: usageHarness,
      results,
      lock,
      logger,
      config: new AgentContainerPruneConfig(RETENTION, 90),
      now: () => NOW,
    });

    const result = await pruner.runManualPass({ dryRun: false });

    expect(result.path).toBe(path);
    expect(result.dryRun).toBe(false);
    expect(result.removed).toHaveLength(0);
    expect(removeStopped).not.toHaveBeenCalled();
    expect(dockerCommands).toEqual([
      ['ps', '-a', '--filter', 'label=com.sulla.workload=agent', '--format', '{{.ID}}'],
      ['inspect', '--size', id],
    ]);
    expect(dockerCommands.some(argv => argv.includes('prune'))).toBe(false);
  });
});

describe('AgentContainerDiskUsageProbe and AgentContainerPruner', () => {
  // risk: storage retention — one backup-retention pass runs once, sees the same low-disk state, and leaves dry runs read-only.
  it('runs backup retention once per pass with dry-run and low-disk context', async() => {
    const retention: AgentContainerRecoveryBackupRetentionPort = {
      run: vi.fn(async() => ({ removedCount: 0, reclaimedBytes: 0, keptCount: 0, wouldDeleteCount: 0, wouldReclaimBytes: 0, rejectedCount: 0, failures: 0 })),
    };
    const { pruner } = makePruner({ recoveryBackupRetention: retention, readings: [snapshot(95), snapshot(95)] });

    await pruner.runManualPass({ dryRun: true });

    expect(retention.run).toHaveBeenCalledTimes(1);
    expect(retention.run).toHaveBeenCalledWith({ dryRun: true, lowDisk: true, nowMs: NOW, passStartedAtMs: NOW });
  });

  // risk: reaper availability — an unavailable backup listing must not fail or block the container cleanup pass.
  it('continues pruning when recovery-backup retention fails', async() => {
    const retention: AgentContainerRecoveryBackupRetentionPort = {
      run: vi.fn(async() => { throw new Error('guest listing unavailable') }),
    };
    const { pruner, logger } = makePruner({ recoveryBackupRetention: retention, readings: [snapshot(50), snapshot(50)] });

    const result = await pruner.runScheduledPass();

    expect(result.status).toBe('completed');
    expect(retention.run).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('continuing container prune'));
  });

  // risk: macOS disk reclamation — a successful container removal must trim before the final host statfs reading.
  it('trims after a container is removed and before the final disk measurement', async() => {
    const events: string[] = [];
    const diskTrimmer: VmDataDiskTrimmerPort = {
      trim: vi.fn(async() => {
        events.push('trim');
        return { attempted: true, ran: true, durationMs: 5 };
      }),
    };
    const usageRead = async() => {
      events.push('usage');
      return snapshot(50);
    };
    const { pruner, inventory } = makePruner({
      containers: [container({ id: 'reclaimed', finishedAtMs: NOW - 30 * HOUR })],
      usageRead,
      diskTrimmer,
    });

    const result = await pruner.runScheduledPass();

    expect(result.removed.map(item => item.id)).toEqual(['reclaimed']);
    expect(events).toEqual(['usage', 'trim', 'usage']);
    expect(inventory.removed).toEqual(['reclaimed']);
  });

  // risk: low-space recovery — deleting verified backups must request a trim before host free space is measured.
  it('trims after recovery-backup retention deleted a backup', async() => {
    const events: string[] = [];
    const retention: AgentContainerRecoveryBackupRetentionPort = {
      run: vi.fn(async() => ({ removedCount: 1, reclaimedBytes: 10, keptCount: 0, wouldDeleteCount: 0, wouldReclaimBytes: 0, rejectedCount: 0, failures: 0 })),
    };
    const diskTrimmer: VmDataDiskTrimmerPort = {
      trim: vi.fn(async() => {
        events.push('trim');
        return { attempted: true, ran: true, durationMs: 5 };
      }),
    };
    const usageRead = async() => {
      events.push('usage');
      return snapshot(50);
    };
    const { pruner } = makePruner({ recoveryBackupRetention: retention, usageRead, diskTrimmer });

    await pruner.runScheduledPass();

    expect(retention.run).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['usage', 'trim', 'usage']);
  });

  // risk: stranded sparse blocks — a pressure pass trims even if this pass removed nothing.
  it('trims on pressure with no container candidates before the final disk measurement', async() => {
    const events: string[] = [];
    const diskTrimmer: VmDataDiskTrimmerPort = {
      trim: vi.fn(async(options) => {
        events.push(`trim:${ String(options?.lowDisk) }`);
        return { attempted: true, ran: true, durationMs: 5 };
      }),
    };
    const usageRead = async() => {
      events.push('usage');
      return snapshot(95);
    };
    const { pruner } = makePruner({ usageRead, diskTrimmer });

    const result = await pruner.runScheduledPass();

    expect(result.removed).toHaveLength(0);
    expect(events).toEqual(['usage', 'trim:true', 'usage']);
  });

  // risk: disk accounting — a throttled trim still needs a final snapshot after pressure removals.
  it('measures after a requested trim even when the trimmer is throttled', async() => {
    const events: string[] = [];
    const diskTrimmer: VmDataDiskTrimmerPort = {
      trim: vi.fn(async() => {
        events.push('trim');
        return { attempted: false, ran: false, skippedReason: 'throttled' };
      }),
    };
    const usageRead = async() => {
      events.push('usage');
      return snapshot(95);
    };
    const { pruner } = makePruner({
      containers: [container({ id: 'pressure-reclaimed', finishedAtMs: NOW - 30 * HOUR })],
      usageRead,
      diskTrimmer,
    });

    const result = await pruner.runScheduledPass();

    expect(result.removed.map(item => item.id)).toEqual(['pressure-reclaimed']);
    expect(events).toEqual(['usage', 'usage', 'trim', 'usage']);
  });

  // risk: host disk exhaustion — less than 15% macOS data-volume free space triggers trim without VM pressure.
  it('trims a healthy-VM pass when macOS data-volume free space is below 15%', async() => {
    const events: string[] = [];
    const macPressure = { vmData: usage(50), dockerRoot: usage(50), macData: usage(86) };
    const diskTrimmer: VmDataDiskTrimmerPort = {
      trim: vi.fn(async(options) => {
        events.push(`trim:${ String(options?.lowDisk) }`);
        return { attempted: true, ran: true, durationMs: 5 };
      }),
    };
    const usageRead = async() => {
      events.push('usage');
      return macPressure;
    };
    const { pruner } = makePruner({ usageRead, diskTrimmer });

    const result = await pruner.runScheduledPass();

    expect(result.path).toBe('timer');
    expect(events).toEqual(['usage', 'trim:true', 'usage']);
  });

  // risk: dependency reclaim — low-disk cache deletion must be followed by trim before the final usage snapshot.
  it('trims after dependency reclaim in lifecycle low-disk mode', async() => {
    const events: string[] = [];
    const inventory = new InventoryHarness([container({ id: 'deps', finishedAtMs: NOW - 30 * 60 * 1_000, persistenceHash: null })]);
    const settings: AgentContainerLifecycleSettings = {
      enabled: true,
      idleRetentionMs: RETENTION,
      lowDiskTriggerFreeBytes: 100,
      lowDiskTargetFreeBytes: 200,
    };
    const logger = loggerHarness();
    const remover = new AgentContainerRemover({
      inventory,
      gate: AgentWorkspaceRemovalGateRegistry.shared(),
      logger,
      gitSafety: { check: async() => ({ safe: true as const }) },
    });
    const lifecycle: AgentContainerLifecycleDependencies = {
      settings,
      policy: new AgentContainerLifecyclePolicy(settings),
      remover,
      reclaimer: {
        reclaim: vi.fn(async() => {
          events.push('reclaim');
          return { bytesFreed: 123, removedPaths: ['node_modules'] };
        }),
      },
    };
    const diskTrimmer: VmDataDiskTrimmerPort = {
      trim: vi.fn(async() => {
        events.push('trim');
        return { attempted: true, ran: true, durationMs: 5 };
      }),
    };
    const usageRead = async() => {
      events.push('usage');
      return snapshot(95);
    };
    const { pruner } = makePruner({ inventory, usageRead, diskTrimmer, lifecycle });

    const result = await pruner.runScheduledPass();

    expect(result.status).toBe('completed');
    expect(events).toEqual(['usage', 'reclaim', 'usage', 'trim', 'usage']);
  });

  // risk: prune reliability — a trimmer failure cannot turn an otherwise successful prune pass into a failure.
  it('continues and measures disk usage when the trimmer unexpectedly rejects', async() => {
    const diskTrimmer: VmDataDiskTrimmerPort = { trim: vi.fn(async() => { throw new Error('fstrim failed'); }) };
    const { pruner, logger } = makePruner({
      readings: [snapshot(95), snapshot(95)],
      diskTrimmer,
    });

    const result = await pruner.runScheduledPass();

    expect(result.status).toBe('completed');
    expect(result.after.vmData).toMatchObject({ ok: true });
    expect(diskTrimmer.trim).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('fstrim failed unexpectedly'));
  });

  // risk: side-effect safety — dry-run and healthy no-reclaim passes never issue a trim.
  it('skips trimming on dry-run and on a healthy timer pass with nothing reclaimed', async() => {
    const diskTrimmer: VmDataDiskTrimmerPort = { trim: vi.fn(async() => ({ attempted: true, ran: true })) };
    const { pruner } = makePruner({ diskTrimmer });

    await pruner.runManualPass({ dryRun: true });
    await pruner.runScheduledPass();

    expect(diskTrimmer.trim).not.toHaveBeenCalled();
  });

  // risk: resource exhaustion — NaN, negative, over-100%, or failed probes must never authorize pressure deletion.
  it('turns nonsense or invalid simulated disk usage into an explicit failure', async() => {
    expect(AgentContainerDiskUsageProbe.outcomeFromBytes(Number.NaN, 0)).toMatchObject({ ok: false });
    const probe = new AgentContainerDiskUsageProbe(
      { read: async() => ({ vmData: usage(20), dockerRoot: usage(20) }) },
      { read: async() => usage(20) },
    );

    expect(await probe.read(Number.NaN)).toMatchObject({ vmData: { ok: false }, dockerRoot: { ok: false }, macData: { ok: false } });
  });

  // risk: resource exhaustion — probe failure may still allow age-based cleanup but must suppress the 90% path.
  it.each([
    ['failed probe', unavailableSnapshot()],
    ['nonsense probe', nonsenseSnapshot()],
  ])('fails closed on a %s and runs only the timer path', async(_label, initial) => {
    const young = container({ finishedAtMs: NOW - DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS + 1 });
    const { pruner, inventory } = makePruner({ containers: [young], readings: [initial, initial] });

    const result = await pruner.runScheduledPass();

    expect(result.path).toBe('timer');
    expect(result.removed).toHaveLength(0);
    expect(inventory.removed).toHaveLength(0);
    expect(result.skippedCounts['finished-grace-not-met']).toBe(1);
  });

  // risk: data loss — an expired/missing row is not proof that a task cannot restart.
  it('keeps a stopped container after its terminal job row expired', async() => {
    const expired = container({ id: 'expired-row', finishedAtMs: NOW - RETENTION - 1 });
    const inventory = new InventoryHarness([expired]);
    const { pruner } = makePruner({
      inventory,
      job: { status: 'missing-job' },
      readings: [snapshot(50), snapshot(50)],
    });

    const result = await pruner.runScheduledPass();

    expect(result.path).toBe('timer');
    expect(inventory.removed).toEqual([]);
    expect(result.skippedCounts['job-state-unknown']).toBe(1);
  });

  // risk: disk exhaustion — pressure removes oldest eligible containers first, remeasures after each, then stops below threshold.
  it('prunes oldest-first and stops when all measured filesystems fall under threshold', async() => {
    const oldest = container({ id: 'oldest', finishedAtMs: NOW - 30 * 60 * 60 * 1_000 });
    const middle = container({ id: 'middle', finishedAtMs: NOW - 28 * 60 * 60 * 1_000 });
    const newest = container({ id: 'newest', finishedAtMs: NOW - 26 * 60 * 60 * 1_000 });
    const inventory = new InventoryHarness([newest, middle, oldest]);
    const { pruner } = makePruner({ inventory, readings: [snapshot(95), snapshot(92), snapshot(85)] });

    const result = await pruner.runScheduledPass();

    expect(result.path).toBe('pressure');
    expect(inventory.removed).toEqual(['oldest', 'middle']);
    expect(result.removed.map(item => item.id)).toEqual(['oldest', 'middle']);
    expect(result.after.vmData).toMatchObject({ ok: true, reading: { usedPercent: 85 } });
  });

  // risk: data loss — a 90% event with only running or active jobs must be explicit and touch nothing.
  it('reports zero-candidate pressure plainly and removes no active worker', async() => {
    const active = container({ id: 'active', name: 'sulla-agent-live-0', running: true, status: 'running' });
    const inventory = new InventoryHarness([active]);
    const { pruner } = makePruner({ inventory, job: ACTIVE, readings: [snapshot(92), snapshot(92)] });

    const result = await pruner.runScheduledPass();

    expect(inventory.removed).toHaveLength(0);
    expect(result.message).toBe('disk at 92.0%: nothing to prune, 1 agent containers still running/active');
  });

  // risk: data loss — an agent that resumes or starts between inventory and rm must be retained.
  it('rechecks container and durable job eligibility immediately before rm', async() => {
    const stopped = container({ id: 'race' });
    const inventory = new InventoryHarness([stopped]);
    inventory.changeOnReinspection('race', { ...stopped, running: true, status: 'running' });
    let lookup = 0;
    const { pruner } = makePruner({
      inventory,
      jobLookup: async() => ++lookup === 1 ? TERMINAL : ACTIVE,
      readings: [snapshot(95), snapshot(95)],
    });

    const result = await pruner.runScheduledPass();

    expect(inventory.removed).toHaveLength(0);
    expect(result.skippedCounts['recheck-container-running']).toBe(1);
  });

  // risk: accidental deletion — manual dry runs list exact eligible containers but never call Docker rm.
  it('reports a simulated pressure plan without removing anything in dry-run mode', async() => {
    const item = container({ id: 'planned', finishedAtMs: NOW - 2 * HOUR });
    const inventory = new InventoryHarness([item]);
    const { pruner } = makePruner({ inventory, usageRead: async(simulation) => simulation === undefined ? snapshot(40) : snapshot(simulation) });

    const result = await pruner.runManualPass({ dryRun: true, simulateUsagePercent: 95 });

    expect(result).toMatchObject({ trigger: 'manual', path: 'pressure', dryRun: true, simulatedUsagePercent: 95 });
    expect(result.planned.map(candidate => candidate.id)).toEqual(['planned']);
    expect(inventory.removed).toHaveLength(0);
  });

  // risk: accidental deletion — every simulated-usage pass must force dry-run and never reach Docker rm.
  it('never removes a container for a simulated-pressure pass even when dryRun is false', async() => {
    const item = container({ id: 'simulated-pressure', finishedAtMs: NOW - 2 * HOUR });
    const inventory = new InventoryHarness([item]);
    const removeStopped = vi.spyOn(inventory, 'removeStopped');
    const usageReads: number[] = [];
    const { pruner } = makePruner({
      inventory,
      usageRead: async(simulation) => {
        usageReads.push(simulation ?? -1);
        return snapshot(simulation ?? 10);
      },
    });

    const result = await pruner.runManualPass({ dryRun: false, simulateUsagePercent: 95 });

    expect(result).toMatchObject({ trigger: 'manual', path: 'pressure', dryRun: true, simulatedUsagePercent: 95 });
    expect(result.planned.map(candidate => candidate.id)).toEqual([item.id]);
    expect(result.removed).toHaveLength(0);
    expect(inventory.removed).toHaveLength(0);
    expect(removeStopped).not.toHaveBeenCalled();
    expect(usageReads).toEqual([95]);
    expect(result.after.vmData).toMatchObject({ ok: true, reading: { usedPercent: 95 } });
  });

  // risk: accidental deletion — a malformed simulation value cannot fall through to timer pruning or Docker inventory.
  it('rejects invalid simulated pressure before inventory or removal', async() => {
    const inventory = new InventoryHarness([container({ finishedAtMs: NOW - 30 * 60 * 60 * 1_000 })]);
    const { pruner } = makePruner({ inventory });

    const result = await pruner.runManualPass({ dryRun: false, simulateUsagePercent: Number.POSITIVE_INFINITY });

    expect(result.status).toBe('failed');
    expect(result.message).toContain('Invalid simulated disk usage percentage');
    expect(inventory.removed).toHaveLength(0);
  });
});

describe('AgentContainerPruner chat-lifecycle containers', () => {
  // risk: data loss — C8: an old exited top-level chat container is kept, without querying the delegated-job registry.
  it('C8 keeps an exited chat container past retention without querying the delegated-job registry', async() => {
    const id = 'chat-expired';
    const finishedAt = new Date(NOW - RETENTION - 1).toISOString();
    const inspect = {
      Id: id,
      Name: '/sulla-agent-chat-thread-1',
      Config: { Labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': 'chat-thread-1' } },
      State: { Running: false, Status: 'exited', FinishedAt: finishedAt },
      Created: finishedAt,
      SizeRw: 12_000,
    };
    const dockerCommands: string[][] = [];
    const docker = {
      run: vi.fn(async(argv: string[]) => {
        dockerCommands.push([...argv]);
        if (argv[0] === 'ps') return `${ id }\n`;
        if (argv[0] === 'inspect') return JSON.stringify([inspect]);
        if (argv[0] === 'rm') return '';
        throw new Error(`unexpected Docker command: ${ argv.join(' ') }`);
      }),
    };
    const inventory = new AgentContainerInventory(docker);
    const jobRegistry = { getTaskState: vi.fn(async() => TERMINAL) };
    const logger = loggerHarness();
    const results = { save: vi.fn(async(_result: AgentContainerPruneLastResult) => {}), read: vi.fn(async() => undefined) };
    const lock = new LockHarness();
    const usageHarness = new UsageHarness([snapshot(50), snapshot(50)]);
    const pruner = new AgentContainerPruner({
      inventory,
      jobs: jobRegistry,
      policy: new AgentContainerPruneEligibilityPolicy(RETENTION),
      usage: usageHarness,
      results,
      lock,
      logger,
      config: new AgentContainerPruneConfig(RETENTION, 90),
      now: () => NOW,
    });

    const result = await pruner.runScheduledPass();

    expect(result.removed).toEqual([]);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
    expect(jobRegistry.getTaskState).not.toHaveBeenCalled();
    expect(dockerCommands).toEqual([
      ['ps', '-a', '--filter', 'label=com.sulla.workload=agent', '--format', '{{.ID}}'],
      ['inspect', '--size', id],
    ]);
  });

  // risk: data loss — C8: timer cleanup keeps chat containers.
  it('C8 keeps an exited chat container on the timer', async() => {
    const young = chatContainer({ id: 'chat-young', finishedAtMs: NOW - 60 * 60 * 1_000 });
    const inventory = new InventoryHarness([young]);
    const jobLookup = vi.fn(async() => TERMINAL);
    const { pruner } = makePruner({ inventory, jobLookup });

    const result = await pruner.runScheduledPass();

    expect(inventory.removed).toHaveLength(0);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
    expect(jobLookup).not.toHaveBeenCalled();
  });

  // risk: data loss — C8: disk pressure never removes a chat container either.
  it('C8 keeps a dead chat container under disk pressure', async() => {
    const young = chatContainer({ id: 'chat-pressure-young', status: 'dead', finishedAtMs: NOW - 60 * 60 * 1_000 });
    const inventory = new InventoryHarness([young]);
    const jobLookup = vi.fn(async() => TERMINAL);
    const { pruner } = makePruner({ inventory, jobLookup, readings: [snapshot(95), snapshot(95)] });

    const result = await pruner.runScheduledPass();

    expect(result.path).toBe('pressure');
    expect(inventory.removed).toEqual([]);
    expect(result.skippedCounts['chat-never-removed']).toBe(1);
    expect(jobLookup).not.toHaveBeenCalled();
  });

  // risk: data loss — a chat container can never be removed while Docker reports it running.
  it('never prunes a running chat container', async() => {
    const running = chatContainer({ id: 'chat-running', running: true, status: 'running' });
    const inventory = new InventoryHarness([running]);
    const { pruner } = makePruner({ inventory, readings: [snapshot(95), snapshot(95)] });

    const result = await pruner.runScheduledPass();

    expect(inventory.removed).toHaveLength(0);
    expect(result.skippedCounts['container-running']).toBe(1);
  });

  // risk: service data loss — compose-owned containers remain protected even when carrying a chat job-id.
  it('never prunes a compose-labelled chat container', async() => {
    const protectedContainer = chatContainer({
      id: 'chat-compose-protected',
      labels: {
        'com.sulla.workload': 'agent',
        'com.sulla.job-id': 'chat-thread-1',
        'com.docker.compose.project': 'sulla',
      },
    });
    const inventory = new InventoryHarness([protectedContainer]);
    const { pruner } = makePruner({ inventory, readings: [snapshot(95), snapshot(95)] });

    const result = await pruner.runScheduledPass();

    expect(inventory.removed).toHaveLength(0);
    expect(result.skippedCounts['protected-container']).toBe(1);
  });

  // risk: data loss — missing or malformed Docker FinishedAt timestamps cannot authorize deletion.
  it.each([
    ['missing', undefined],
    ['invalid', 'not-a-timestamp'],
  ])('keeps a chat container with a %s Docker FinishedAt', async(_label, finishedAt) => {
    const id = `chat-finished-at-${ _label }`;
    const state = { Running: false, Status: 'exited', ...(finishedAt === undefined ? {} : { FinishedAt: finishedAt }) };
    const inspect = {
      Id: id,
      Name: '/sulla-agent-chat-thread-1',
      Config: { Labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': 'chat-thread-1' } },
      State: state,
      Created: new Date(NOW - 30 * 60 * 60 * 1_000).toISOString(),
      SizeRw: 12_000,
    };
    const docker = {
      run: vi.fn(async(argv: string[]) => {
        if (argv[0] === 'ps') return `${ id }\n`;
        if (argv[0] === 'inspect') return JSON.stringify([inspect]);

        return '';
      }),
    };
    const inventory = new AgentContainerInventory(docker);
    const jobRegistry = { getTaskState: vi.fn(async() => TERMINAL) };
    const logger = loggerHarness();
    const results = { save: vi.fn(async(_result: AgentContainerPruneLastResult) => {}), read: vi.fn(async() => undefined) };
    const lock = new LockHarness();
    const usageHarness = new UsageHarness([snapshot(95), snapshot(95)]);
    const pruner = new AgentContainerPruner({
      inventory,
      jobs: jobRegistry,
      policy: new AgentContainerPruneEligibilityPolicy(RETENTION),
      usage: usageHarness,
      results,
      lock,
      logger,
      config: new AgentContainerPruneConfig(RETENTION, 90),
      now: () => NOW,
    });

    const result = await pruner.runScheduledPass();

    expect(result.skippedCounts['invalid-finished-at']).toBe(1);
    expect(jobRegistry.getTaskState).not.toHaveBeenCalled();
    expect(docker.run).toHaveBeenCalledTimes(2);
    expect(docker.run.mock.calls.some(([argv]) => argv[0] === 'rm')).toBe(false);
  });
});

describe('AgentContainerPruneScheduler', () => {
  // risk: data loss — simultaneous timer and pressure ticks must never start two rm sequences.
  it('single-flights overlapping timer passes and logs the joined caller', async() => {
    let settle!: (result: AgentContainerPruneLastResult) => void;
    const result = {} as AgentContainerPruneLastResult;
    let entered!: () => void;
    const passEntered = new Promise<void>(resolve => { entered = resolve });
    const pruner = {
      runScheduledPass: vi.fn(() => {
        entered();
        return new Promise<AgentContainerPruneLastResult>(resolve => { settle = value => resolve(value) });
      }),
    };
    const logger = loggerHarness();
    const scheduler = new AgentContainerPruneScheduler(pruner, logger);

    const first = scheduler.runNow();
    await passEntered;
    const second = scheduler.runNow();
    expect(pruner.runScheduledPass).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('Agent-container prune tick joined the active single-flight pass.');
    settle(result);
    await Promise.all([first, second]);
  });
});
