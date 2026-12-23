// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AbandonedRunReaper } from './AbandonedRunReaper.js';
import { MachineWorkflowAdmission } from './MachineWorkflowAdmission.js';
import { waitForRunnerHandshake } from './managerLifecycle.js';

async function readConfiguredRunnerHandshakeTimeout(value?: string): Promise<number> {
  const previousRole = process.env.SULLA_WORKFLOW_ROLE;
  const previousTimeout = process.env.SULLA_WORKFLOW_RUNNER_HANDSHAKE_TIMEOUT_MS;
  try {
    process.env.SULLA_WORKFLOW_ROLE = 'runner';
    if (value === undefined) delete process.env.SULLA_WORKFLOW_RUNNER_HANDSHAKE_TIMEOUT_MS;
    else process.env.SULLA_WORKFLOW_RUNNER_HANDSHAKE_TIMEOUT_MS = value;
    vi.resetModules();
    const { config } = await import('./config.js');
    return config.runnerHandshakeTimeoutMs;
  } finally {
    if (previousRole === undefined) delete process.env.SULLA_WORKFLOW_ROLE;
    else process.env.SULLA_WORKFLOW_ROLE = previousRole;
    if (previousTimeout === undefined) delete process.env.SULLA_WORKFLOW_RUNNER_HANDSHAKE_TIMEOUT_MS;
    else process.env.SULLA_WORKFLOW_RUNNER_HANDSHAKE_TIMEOUT_MS = previousTimeout;
    vi.resetModules();
  }
}

// Story: Jonathon can cap top-level desktop workflow jobs without losing work, so overflow waits FIFO and starts as slots free
// Asked: 2026-12-10 · Source: epic brief W1/W4
// Catches: overflow runs being rejected, promoted out of order, or cap changes mutating already-running work
it('queues overflow and drains the persistent queue FIFO as capacity changes', async() => {
  const state = { running: 2, queue: ['third', 'fourth'] as string[], cap: 2 };
  const launched: string[] = [];
  const repository = {
    lockMachine: vi.fn(),
    countRunningTopLevel: vi.fn(async() => state.running),
    hasEligibleQueuedTopLevel: vi.fn(async() => false),
    failUnlaunchableQueued: vi.fn(async() => []),
    promoteQueued: vi.fn(async(_client, limit: number) => state.queue.splice(0, limit).map(execution_id => ({ execution_id, workflow_id: 'wf', workflow_name: 'Workflow' }))),
    withTransaction: vi.fn(async(action: any) => action({})),
    failUnownedRunnerLaunch: vi.fn(),
  };
  const admission = new MachineWorkflowAdmission(repository as any, { readBudgetPolicy: async() => ({ machine: { max_concurrent_workers: state.cap } }) }, async id => { launched.push(id); return 'runner' }, async() => {});

  expect(await admission.decideStart({} as any)).toEqual({ status: 'queued', cap: 2 });
  await admission.drain();
  expect(launched).toEqual([]);
  state.running = 1;
  await admission.drain();
  expect(launched).toEqual(['third']);
  state.running = 0;
  state.cap = 3;
  await admission.drain();
  expect(launched).toEqual(['third', 'fourth']);
  state.running = 4;
  state.cap = 1;
  await admission.drain();
  expect(state.running).toBe(4);
});

// Story: Jonathon's queued workflow jobs recover after restart instead of staying stuck or leaking a slot after launch failure
// Asked: 2026-12-10 · Source: epic brief W5
// Catches: startup not draining persisted work, orphan rows remaining queued, or failed launches retaining a running slot
it('drains persisted work on startup, fails orphans, and settles a failed promoted launch', async() => {
  const failed = { execution_id: 'orphan', workflow_id: 'gone', workflow_name: null };
  const promoted = { execution_id: 'persisted', workflow_id: 'wf', workflow_name: 'Workflow' };
  const emitted: Array<[string, string, Record<string, unknown>]> = [];
  const onError = vi.fn();
  let drainCount = 0;
  const repository = {
    lockMachine: vi.fn(), countRunningTopLevel: vi.fn(async() => 0), hasEligibleQueuedTopLevel: vi.fn(async() => false),
    failUnlaunchableQueued: vi.fn(async() => drainCount++ === 0 ? [failed] : []),
    promoteQueued: vi.fn(async() => drainCount === 1 ? [promoted] : []),
    withTransaction: vi.fn(async(action: any) => action({})),
    failUnownedRunnerLaunch: vi.fn(async() => promoted),
  };
  const clock = { setInterval: vi.fn(() => 7 as any), clearInterval: vi.fn() };
  const admission = new MachineWorkflowAdmission(repository as any, { readBudgetPolicy: async() => ({ machine: { max_concurrent_workers: 1 } }) }, async() => { throw new Error('runner down') }, async(id, _wf, type, payload) => { emitted.push([id, type, payload]) }, clock as any, 3000, onError);

  await admission.start();
  await vi.waitFor(() => expect(repository.failUnownedRunnerLaunch).toHaveBeenCalledWith('persisted'));
  expect(emitted).toContainEqual(['orphan', 'workflow_failed', { error: 'workflow_unavailable' }]);
  expect(emitted).toContainEqual(['persisted', 'workflow_failed', { error: 'runner_launch_failed' }]);
  expect(clock.setInterval).toHaveBeenCalledOnce();
});

// Story: Jonathon's nested workflow runs remain part of their parent and never consume or wait for another machine slot
// Asked: 2026-12-10 · Source: epic brief W6
// Catches: a child execution being queued behind the top-level machine cap
it('admits child runs immediately without reading or locking the machine cap', async() => {
  const repository = { lockMachine: vi.fn(), countRunningTopLevel: vi.fn(), hasEligibleQueuedTopLevel: vi.fn() };
  const settings = { readBudgetPolicy: vi.fn() };
  const admission = new MachineWorkflowAdmission(repository as any, settings, vi.fn(), vi.fn());
  expect(await admission.decideStart({} as any, 'parent')).toEqual({ status: 'running', cap: null });
  expect(repository.lockMachine).not.toHaveBeenCalled();
  expect(settings.readBudgetPolicy).not.toHaveBeenCalled();
});

// Story: Jonathon can leave the workflow-job cap unset or invalid so workflow starts remain unlimited
// Asked: 2026-12-10 · Source: epic brief W3
// Catches: missing or malformed settings accidentally queueing workflow jobs
it.each([undefined, {}, { machine: {} }, { machine: { max_concurrent_workers: '2' } }, { machine: { max_concurrent_workers: -1 } }])('treats an unset or invalid cap as unlimited', async policy => {
  const repository = { lockMachine: vi.fn(), countRunningTopLevel: vi.fn(), hasEligibleQueuedTopLevel: vi.fn(async() => false) };
  const admission = new MachineWorkflowAdmission(repository as any, { readBudgetPolicy: async() => policy }, vi.fn(), vi.fn());
  expect(await admission.decideStart({} as any)).toEqual({ status: 'running', cap: null });
  expect(repository.countRunningTopLevel).not.toHaveBeenCalled();
});


// Story: Jonathon's queued workflow jobs keep their place so newer manager starts cannot jump the persistent FIFO
// Asked: 2026-12-10 · Source: epic brief W1 + Opus review finding
// Catches: a new start running in a free slot while older eligible rows remain queued
it('queues a new manager start behind any eligible queued top-level run', async() => {
  const repository = {
    lockMachine: vi.fn(),
    hasEligibleQueuedTopLevel: vi.fn(async() => true),
    countRunningTopLevel: vi.fn(async() => 0),
  };
  const admission = new MachineWorkflowAdmission(repository as any, { readBudgetPolicy: async() => ({ machine: { max_concurrent_workers: 2 } }) }, vi.fn(), vi.fn());

  expect(await admission.decideStart({} as any)).toEqual({ status: 'queued', cap: 2 });
  expect(repository.countRunningTopLevel).toHaveBeenCalledOnce();
});

// risk: availability — a missing timeout config must leave enough time for cold workflow runners to acquire their lease.
it('defaults runner handshake wait to 45000 ms', async() => {
  expect(await readConfiguredRunnerHandshakeTimeout()).toBe(45_000);
});

// risk: availability — managers need a deployment-level escape hatch for slower or faster runner startups.
it('reads runner handshake timeout from the environment', async() => {
  expect(await readConfiguredRunnerHandshakeTimeout('12000')).toBe(12_000);
});

// risk: availability — malformed operator input must not create an immediate or unbounded runner wait.
it.each(['', 'not-a-number', '12s', '1.5'])('uses the default for invalid runner handshake timeout %j', async value => {
  expect(await readConfiguredRunnerHandshakeTimeout(value)).toBe(45_000);
});

// risk: availability — clamp extremes so typo-sized values cannot make runners time out too early or wait indefinitely.
it.each([['1', 5_000], ['300001', 300_000]] as const)('clamps runner handshake timeout %s to %i ms', async(value, expected) => {
  expect(await readConfiguredRunnerHandshakeTimeout(value)).toBe(expected);
});

// risk: availability — slow cold starts need a structured elapsed-time signal without exposing runner credentials.
it('logs a ready runner handshake with elapsed milliseconds', async() => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const db = {
    query: vi.fn(async() => ({
      rows: [{ status: 'running', runner_id: 'runner-1', owner_id: 'owner-1', lease_token: 'test-only', heartbeat_at: new Date(), lease_expires_at: new Date() }],
      rowCount: null,
    })),
  };

  await waitForRunnerHandshake({
    db: db as any,
    launcher: { stopRunner: vi.fn() },
    emit: vi.fn(),
    executionId: 'execution-1',
    runnerId: 'runner-1',
    timeoutMs: 100,
    logger,
  });

  expect(logger.info).toHaveBeenCalledOnce();
  const entry = JSON.parse(String(logger.info.mock.calls[0]?.[0]));
  expect(entry).toMatchObject({ event: 'workflow_runner_handshake', outcome: 'ready', timeout_ms: 100 });
  expect(entry.elapsed_ms).toEqual(expect.any(Number));
  expect(logger.warn).not.toHaveBeenCalled();
});

// risk: availability — a timed-out launch must be durably failed and its unowned runner stopped.
it('settles a timed-out runner handshake and stops the runner', async() => {
  const logger = { info: vi.fn(), warn: vi.fn() };
  const db = {
    query: vi.fn(async(sql: string) => sql.startsWith('UPDATE workflow_executions')
      ? { rows: [{ workflow_id: 'workflow-1' }], rowCount: 1 }
      : { rows: [{ status: 'running', runner_id: 'runner-1' }], rowCount: null }),
  };
  const stopRunner = vi.fn(async() => {});
  const emit = vi.fn(async() => {});

  await expect(waitForRunnerHandshake({
    db: db as any,
    launcher: { stopRunner },
    emit,
    executionId: 'execution-1',
    runnerId: 'runner-1',
    timeoutMs: 5,
    pollMs: 1,
    logger,
  })).rejects.toThrow('runner failed to acquire a workflow lease before launch timeout');

  expect(db.query).toHaveBeenCalledWith(expect.stringContaining("SET status='failed'"), [
    'execution-1', 'runner_handshake_timeout', 'runner-1',
  ]);
  expect(emit).toHaveBeenCalledWith('execution-1', 'workflow-1', 'workflow_failed', { error: 'runner_handshake_timeout' });
  expect(stopRunner).toHaveBeenCalledOnce();
  expect(logger.warn).toHaveBeenCalledOnce();
  const entry = JSON.parse(String(logger.warn.mock.calls[0]?.[0]));
  expect(entry).toMatchObject({ event: 'workflow_runner_handshake', outcome: 'timeout', timeout_ms: 5 });
  expect(entry.elapsed_ms).toEqual(expect.any(Number));
  expect(logger.info).not.toHaveBeenCalled();
});

// risk: availability — the reaper must not settle a cold runner while the manager is waiting for its 45 s handshake.
it('does not reap a runner while its 45-second handshake holds the workflow-launch lock', async() => {
  const executionId = 'execution-1';
  const launchLockKey = `workflow-launch:${ executionId }`;
  const handshake = { timeoutMs: 45_000, startedAt: Date.now() - 10_000, status: 'pending' as const };
  const lockClient = { query: vi.fn(), release: vi.fn() };
  const row = {
    execution_id: executionId,
    workflow_id: 'workflow-1',
    status: 'running',
    runner_id: 'runner-1',
    started_at: new Date(handshake.startedAt),
    owner_id: null,
    lease_token: null,
    lease_expires_at: null,
    heartbeat_at: null,
  };
  const runs = {
    candidates: vi.fn(async() => [row]),
    tryLaunchLock: vi.fn(async(_client: any, key: string) => !(key === launchLockKey && handshake.status === 'pending')),
    releaseLaunchLock: vi.fn(async() => {}),
    failIfUnchanged: vi.fn(async() => ({ rows: [{ workflow_id: 'workflow-1' }], rowCount: 1 })),
  };
  const stopRunner = vi.fn(async() => {});
  const emit = vi.fn(async() => {});
  const isLaunching = vi.fn(() => false);
  const reaper = new AbandonedRunReaper({
    db: {} as any,
    lockPool: { connect: async() => lockClient },
    launcher: { runnerExists: vi.fn(async() => false), stopRunner },
    emit,
    isLaunching,
    managerStartedAt: new Date(handshake.startedAt - 10_000),
    location: 'desktop',
    leaseGraceSeconds: 0,
  }, runs as any);

  expect(await reaper.reap()).toEqual([]);

  expect(isLaunching).toHaveBeenCalledWith(executionId);
  expect(runs.tryLaunchLock).toHaveBeenCalledWith(lockClient, launchLockKey);
  expect(runs.failIfUnchanged).not.toHaveBeenCalled();
  expect(stopRunner).not.toHaveBeenCalled();
  expect(emit).not.toHaveBeenCalled();
  expect(lockClient.release).toHaveBeenCalledOnce();
});
