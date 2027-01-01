// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// A launch (or wake) holds the shared per-hash removal gate from inventory
// through container start, so a removal of the same persistence hash is
// serialised with it: a removal never runs while a launch holds the hash, and
// a launch that arrives during a removal waits for it. There is no restore: a
// removed container simply gets a fresh one. Replaces the gate coverage that
// left with AgentWorkspaceRestoreWakeFlow.spec.

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerWakeFlow, ContainerStopReasonPolicy } from '@pkg/agent/services/AgentContainerWakeFlow';
import { AgentContainerAlreadyRunningError } from '@pkg/agent/services/AgentContainerWorkspaceRecovery';
import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type { AgentContainerInventoryItem } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { AgentContainerRemover } from '@pkg/main/agentContainerPrune/AgentContainerRemover';

const HASH = 'a'.repeat(32);
const OTHER_HASH = 'b'.repeat(32);

function stopped(id: string, persistenceHash: string): AgentContainerInventoryItem {
  return {
    id,
    name: `sulla-agent-${ id }-0-gen`,
    labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': id, 'com.sulla.task-index': '0', 'com.sulla.persistence-hash': persistenceHash },
    running: false,
    status: 'exited',
    finishedAtMs: Date.parse('2026-12-10T00:00:00.000Z'),
    createdAtMs: Date.parse('2026-12-09T23:00:00.000Z'),
    startedAt: '2026-12-09T23:00:00.000Z',
    sizeRwBytes: 1024,
    persistenceHash,
  };
}

/** Docker stand-in whose `docker rm` can be held open to model a removal in flight. */
class Docker {
  readonly containers = new Map<string, AgentContainerInventoryItem>();
  readonly events: string[] = [];
  holdRemove?: Promise<void>;

  add(item: AgentContainerInventoryItem): this {
    this.containers.set(item.id, item);
    return this;
  }

  async inspect(id: string): Promise<AgentContainerInventoryItem> {
    const found = this.containers.get(id);
    if (!found) throw new Error(`No such container: ${ id }`);
    return { ...found };
  }

  async removeStopped(id: string): Promise<void> {
    this.events.push(`rm-start:${ id }`);
    await this.holdRemove;
    this.containers.delete(id);
    this.events.push(`rm-done:${ id }`);
  }
}

function rig() {
  const gate = new AgentWorkspaceRemovalGate();
  const docker = new Docker();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const remover = new AgentContainerRemover({ gate, inventory: docker, logger , gitSafety: { check: async() => ({ safe: true as const }) } });
  const sleeps: number[] = [];
  const flow = new AgentContainerWakeFlow(gate, logger, async ms => { sleeps.push(ms) }, 5);

  return { gate, docker, logger, remover, flow, sleeps };
}

const removable = { reason: 'parked', stillRemovable: async() => true };

describe('AgentContainerWakeFlow: a launch and a removal of the same hash are serialised', () => {
  // risk: data loss — a removal must not delete a container a launch is starting from.
  it('skips the removal while a launch holds the gate, then removes once the launch releases it', async() => {
    const { gate, docker, remover, flow } = rig();
    const container = stopped('p1', HASH);
    docker.add(container);

    const hold = await flow.holdRemovalGate(HASH);
    expect(hold?.contended).toBe(false);
    expect(gate.holder(HASH)).toBe('launch');

    const during = await remover.remove({ container, ...removable });
    expect(during).toEqual({ status: 'skipped', reason: 'gate-held-by-launch' });
    expect(docker.containers.has('p1')).toBe(true);
    expect(docker.events).toEqual([]);

    await hold?.release();
    expect(gate.isHeld(HASH)).toBe(false);

    const after = await remover.remove({ container, ...removable });
    expect(after).toEqual({ status: 'removed', sizeRwBytes: 1024 });
    expect(docker.containers.has('p1')).toBe(false);
  });

  // risk: wake races removal — a launch arriving mid-removal waits until docker rm has finished, and knows it was contended.
  it('makes a launch that arrives during a removal wait for the removal to finish', async() => {
    const { gate, docker, remover, flow } = rig();
    const container = stopped('p2', HASH);
    docker.add(container);
    let finishRemove!: () => void;
    docker.holdRemove = new Promise<void>(resolve => { finishRemove = resolve });

    const removal = remover.remove({ container, ...removable });
    await vi.waitFor(() => expect(docker.events).toEqual(['rm-start:p2']));
    expect(gate.holder(HASH)).toBe('removal');

    let launchAcquired = false;
    const launch = flow.holdRemovalGate(HASH).then(hold => {
      launchAcquired = true;
      docker.events.push('launch-acquired');
      return hold;
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(launchAcquired).toBe(false);
    expect(gate.hasWaiter(HASH)).toBe(true);

    finishRemove();
    expect(await removal).toEqual({ status: 'removed', sizeRwBytes: 1024 });
    const hold = await launch;

    expect(hold?.contended).toBe(true);
    expect(docker.events).toEqual(['rm-start:p2', 'rm-done:p2', 'launch-acquired']);
    expect(gate.holder(HASH)).toBe('launch');
    await hold?.release();
    expect(gate.isHeld(HASH)).toBe(false);
  });

  // risk: wake latency — holding one hash never blocks the removal of another hash.
  it('does not block the removal of a different hash', async() => {
    const { docker, remover, flow } = rig();
    const other = stopped('o1', OTHER_HASH);
    docker.add(other);

    const hold = await flow.holdRemovalGate(HASH);
    const outcome = await remover.remove({ container: other, ...removable });
    await hold?.release();

    expect(outcome).toEqual({ status: 'removed', sizeRwBytes: 1024 });
  });

  // risk: deadlock — a launch with no persistence hash takes no gate.
  it('takes no gate for a launch without a persistence hash', async() => {
    const { gate, flow } = rig();

    expect(await flow.holdRemovalGate(undefined)).toBeUndefined();
    expect(gate.isHeld(HASH)).toBe(false);
  });
});

describe('AgentContainerWakeFlow.findRetained', () => {
  // risk: double resume — "already running" right after a contended removal means "not yet stopped": retry.
  it('retries an already-running inventory only when a removal held the gate on arrival', async() => {
    const { flow, sleeps } = rig();
    const find = vi.fn()
      .mockRejectedValueOnce(new AgentContainerAlreadyRunningError('sulla-agent-p3-0-gen'))
      .mockResolvedValueOnce('retained');

    await expect(flow.findRetained(find, true)).resolves.toBe('retained');
    expect(find).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([5]);
  });

  // risk: double resume — without contention, "already running" is a real second resume and must fail.
  it('rethrows already-running without contention, and gives up after the retry limit', async() => {
    const { flow } = rig();
    const running = () => Promise.reject(new AgentContainerAlreadyRunningError('sulla-agent-p4-0-gen'));

    await expect(flow.findRetained(running, false)).rejects.toBeInstanceOf(AgentContainerAlreadyRunningError);
    const always = vi.fn(running);
    await expect(flow.findRetained(always, true)).rejects.toBeInstanceOf(AgentContainerAlreadyRunningError);
    expect(always).toHaveBeenCalledTimes(AgentContainerWakeFlow.ALREADY_RUNNING_RETRIES + 1);
  });
});

describe('Before-stop hook and ContainerStopReasonPolicy', () => {
  // risk: disk exhaustion — every live stop path reaches the fast cache sweep; teardown paths do not.
  it.each([
    ['delegated-task-parked', 'park', true],
    ['delegated-job-completed', 'close', true],
    ['new-conversation', 'close', true],
    ['conversation-idle-timeout', 'idle', true],
    ['stop', 'stop', true],
    ['stop-agent-job', 'stop', true],
    ['failure-stop', 'stop', true],
    ['lifecycle-close', 'abort', true],
    ['lifecycle-abort', 'abort', true],
    ['container-disappeared', 'container-disappeared', false],
    ['service-dispose', 'dispose', false],
    ['app-quit', 'shutdown', false],
  ] as const)('classifies %s as %s (runs hook: %s)', async(reason, kind, runsHook) => {
    const policy = new ContainerStopReasonPolicy();
    const { flow } = rig();
    const hook = { beforeStop: vi.fn(async() => undefined) };

    expect(policy.classify(reason)).toBe(kind);
    expect(policy.runsBeforeStop(kind)).toBe(runsHook);
    await flow.beforeStop(hook, { containerName: 'sulla-agent-x-0-gen', persistenceHash: HASH, reason: policy.classify(reason) });

    expect(hook.beforeStop).toHaveBeenCalledTimes(runsHook ? 1 : 0);
  });

  // risk: availability — a failing hook is logged and never fails the close.
  it('never throws when the hook fails, and skips a container without a persistence hash', async() => {
    const { flow, logger } = rig();
    const hook = { beforeStop: vi.fn(async() => { throw new Error('reclaim exploded') }) };

    await expect(flow.beforeStop(hook, { containerName: 'sulla-agent-y-0-gen', persistenceHash: HASH, reason: 'park' })).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('before-stop hook failed (park): reclaim exploded'));

    hook.beforeStop.mockClear();
    await flow.beforeStop(hook, { containerName: 'sulla-agent-z-0-gen', persistenceHash: '', reason: 'park' });
    expect(hook.beforeStop).not.toHaveBeenCalled();
  });
});
