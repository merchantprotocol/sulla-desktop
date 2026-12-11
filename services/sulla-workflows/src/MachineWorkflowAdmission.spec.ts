// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { MachineWorkflowAdmission } from './MachineWorkflowAdmission.js';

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
  expect(repository.countRunningTopLevel).not.toHaveBeenCalled();
});
