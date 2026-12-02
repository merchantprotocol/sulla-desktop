// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } } }));
const guestCommands = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async(importActual) => {
  const actual = await importActual<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (_command: string, args: string[]) => {
      guestCommands(args);
      return actual.spawn(process.execPath, ['-e', '']);
    },
  };
});

import { createAgentContainer } from '../../../services/AgentContainerLauncher';
import { AgentContainerSlotAdmission } from '../../../services/AgentContainerSlotAdmission';
import { RecoveredAgentTaskDispatcher } from '../../../services/RecoveredAgentTaskDispatcher';

class FakeDockerRuntime {
  ids: string[] = [];
  create = vi.fn(async() => {
    const id = `container-${ this.ids.length + 1 }`;
    this.ids.push(id);
    return id;
  });
  inspect = vi.fn(async(name: string) => {
    const id = name === 'sulla-agent-replacement-0' && this.ids.includes('old-container') ? 'old-container' : undefined;
    if (!id) throw new Error('No such container');
    return { Id: id, Name: `/${ name }`, State: { Running: false }, Config: { Labels: {
      'com.sulla.workload': 'agent', 'com.sulla.job-id': 'replacement', 'com.sulla.task-index': '0',
      'com.sulla.thread-id': 'thread', 'com.sulla.subject': 'subject', 'com.sulla.device-id': 'device',
    } } };
  });
  remove = vi.fn(async(id: string) => { this.ids = this.ids.filter(current => current !== id) });
  start = vi.fn(async(_id: string) => undefined);

  async listAgentContainerIds(): Promise<readonly string[]> { return [...this.ids] }
}

class SlotFixture {
  readonly runtime = new FakeDockerRuntime();
  readonly disk = { state: 'ok' as const, totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
  readonly admission = new AgentContainerSlotAdmission({
    inventory: this.runtime,
    capSettings: { readCap: async() => 1 },
    diskFloorSettings: { readFloorBytes: async() => 3 * 1024 ** 3 },
    diskProbe: { read: async() => this.disk },
  });
  readonly state = { metadata: {} } as any;

  constructor() { fixtures.push(this) }
}

const fixtures: SlotFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.admission.stop();
});

describe('AgentContainerLauncher slot wiring', () => {
  // risk: request cancellation — an API/chat waiter must unlink while the admission owner's initial probe is pending.
  it('cancels an admission owner without waiting for the initial inventory probe', async() => {
    const fixture = new SlotFixture();
    fixture.runtime.listAgentContainerIds = () => new Promise<readonly string[]>(() => {});
    const controller = new AbortController();
    const waiting = fixture.admission.acquire('initial-probe-abort#0', fixture.state, controller.signal);
    const outcome = waiting.then(() => 'granted', error => error.name as string);
    controller.abort();

    await expect(Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve('still waiting'), 30))]))
      .resolves.toBe('AbortError');
    expect(fixture.admission.status('initial-probe-abort#0')).toBeUndefined();
  });

  // risk: soft-cap enforcement — a fresh delegated birth reaches the real launcher and waits before Docker create.
  it('does not call Docker create while an ordinary birth is queued at the cap', async() => {
    const fixture = new SlotFixture();
    fixture.runtime.ids = ['occupied-container'];
    const controller = new AbortController();
    const birth = createAgentContainer(fixture.runtime as any, {
      name: 'sulla-agent-next-0', image: 'agent-image',
    } as any, {
      admission: fixture.admission, state: fixture.state, ownerKey: 'job-next#0', signal: controller.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fixture.admission.status('job-next#0')).toBe('queued: position 1 of 1');
    expect(fixture.runtime.create).not.toHaveBeenCalled();
    controller.abort();
    await expect(birth).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: prepared-birth FIFO — a recheck must retain its original grant ahead of queued births.
  it('revalidates an existing grant without releasing it to a later waiter', async() => {
    const fixture = new SlotFixture();
    const prepared = await fixture.admission.acquire('prepared#0', fixture.state);
    const later = fixture.admission.acquire('later#0', fixture.state);
    await new Promise(resolve => setTimeout(resolve, 0));

    const result = await Promise.race([
      fixture.admission.recheck('prepared#0', fixture.state, prepared).then(grant => grant.reservationId),
      new Promise<string>(resolve => setTimeout(() => resolve('grant-lost-to-fifo'), 50)),
    ]);
    expect(result).toBe(prepared.reservationId);
    expect(fixture.admission.status('later#0')).toBe('queued: position 1 of 1');
    await fixture.admission.release(prepared.reservationId);
    await expect(later).resolves.toHaveProperty('reservationId');
  });

  // risk: in-flight cancellation — aborting after slot grant but during Docker create removes the unstarted container and releases its slot.
  it('removes and releases a container when cancellation arrives during Docker create', async() => {
    const fixture = new SlotFixture();
    const controller = new AbortController();
    let finishCreate!: (id: string) => void;
    fixture.runtime.create.mockImplementation(() => new Promise(resolve => {
      finishCreate = id => {
        fixture.runtime.ids.push(id);
        resolve(id);
      };
    }));
    const birth = createAgentContainer(fixture.runtime as any, {
      name: 'sulla-agent-inflight-0', image: 'agent-image',
    } as any, {
      admission: fixture.admission, state: fixture.state, ownerKey: 'inflight#0', signal: controller.signal,
    });
    await vi.waitFor(() => expect(typeof finishCreate).toBe('function'));

    controller.abort();
    finishCreate('inflight-container');
    await expect(birth).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.runtime.remove).toHaveBeenCalledWith('inflight-container');
    expect(fixture.runtime.ids).toEqual([]);
    const next = await fixture.admission.acquire('next#0', fixture.state);
    await fixture.admission.release(next.reservationId);
  });

  // risk: parent-child progress — a child of the exact live lifecycle can exceed the soft count cap but is still reserved.
  it('starts a child over the soft cap only for its current live parent lifecycle', async() => {
    const fixture = new SlotFixture();
    fixture.runtime.ids = ['occupied-container'];
    const parentState = { metadata: {} } as any;
    fixture.admission.registerLiveLifecycle(parentState);

    await expect(createAgentContainer(fixture.runtime as any, {
      name: 'sulla-agent-child-0', image: 'agent-image',
    } as any, {
      admission: fixture.admission, state: fixture.state, parentState, ownerKey: 'child-job#0',
    })).resolves.toBe('container-2');
    expect(fixture.runtime.create).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const unrelated = fixture.admission.acquire('unrelated#0', fixture.state, controller.signal);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(fixture.admission.status('unrelated#0')).toBe('queued: position 1 of 1');
    controller.abort();
    await expect(unrelated).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: replacement double-charge — a verified retired instance must be removed before its replacement reserves capacity.
  it('replaces a stale same-job incumbent at a full cap without waiting on its own slot', async() => {
    const fixture = new SlotFixture();
    fixture.runtime.ids = ['old-container'];
    const acquire = vi.spyOn(fixture.admission, 'acquire');

    await expect(createAgentContainer(fixture.runtime as any, {
      name: 'sulla-agent-replacement-0', image: 'agent-image', labels: {
        'com.sulla.workload': 'agent', 'com.sulla.job-id': 'replacement', 'com.sulla.task-index': '0',
        'com.sulla.thread-id': 'thread', 'com.sulla.subject': 'subject', 'com.sulla.device-id': 'device',
      },
    } as any, {
      admission: fixture.admission, state: fixture.state, ownerKey: 'replacement#0',
    })).resolves.toBe('container-1');
    expect(fixture.runtime.remove).toHaveBeenCalledWith('old-container');
    expect(fixture.runtime.create).toHaveBeenCalledTimes(1);
    expect(fixture.runtime.remove.mock.invocationCallOrder[0]).toBeLessThan(acquire.mock.invocationCallOrder[0]);
  });

  // risk: disk-floor behavior on the actual birth call — queue text is read-only and work is not failed.
  it('projects the exact waiting text while disk is below floor, without changing lifecycle state', async() => {
    const fixture = new SlotFixture();
    (fixture.disk as any).freeBytes = 2.5 * 1024 ** 3;
    const controller = new AbortController();
    const birth = createAgentContainer(fixture.runtime as any, {
      name: 'sulla-agent-disk-wait-0', image: 'agent-image',
    } as any, {
      admission: fixture.admission, state: fixture.state, ownerKey: 'disk-wait#0', signal: controller.signal,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fixture.admission.status('disk-wait#0')).toBe('waiting: VM disk below floor (2.50 GB free)');
    expect(fixture.runtime.create).not.toHaveBeenCalled();
    controller.abort();
    await expect(birth).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: hard disk floor — all create/start edges must use the fresh disk-only dispatch gate and never dispatch below 3 GB.
  it.each(['conflict retry create', 'persistent start retry', 'attached Docker-start spawn'] as const)(
    'defers %s when the fresh disk check is below floor', async path => {
      const fixture = new SlotFixture();
      fixture.disk.freeBytes = 2.5 * 1024 ** 3;
      const assertFresh = vi.fn();
      const dispatch = vi.fn(async() => 'dispatched');
      const listInventory = vi.spyOn(fixture.runtime, 'listAgentContainerIds');
      const attempt = path === 'attached Docker-start spawn'
        ? async() => {
          await fixture.admission.assertDiskFloorForDispatch(undefined, assertFresh);
          return await dispatch();
        }
        : () => fixture.admission.dispatchWithDiskFloor(undefined, assertFresh, dispatch);

      await expect(attempt()).rejects.toMatchObject({ name: 'ContainerSlotDiskFloorDeferred' });
      expect(dispatch).not.toHaveBeenCalled();
      expect(assertFresh).toHaveBeenCalledOnce();
      expect(listInventory).not.toHaveBeenCalled();
    },
  );

  // risk: restart replay integrity — a worker interrupted before first start must replay exactly once with its saved brief, contract, thread, and generation.
  it('replays a fresh pre-start interruption through the recovered-task dispatcher once', async() => {
    const fixture = new SlotFixture();
    const job: any = {
      jobId: 'restart-job', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
      tasks: [{
        agentId: 'worker', label: 'worker', prompt: 'the original brief', status: 'running',
        threadId: 'restart-thread', generation: 7, contract: { name: 'result', description: 'original contract', schema: { type: 'object' } },
      }],
    };
    const interrupted = new AbortController();
    interrupted.abort();
    await expect(createAgentContainer(fixture.runtime as any, {
      name: 'sulla-agent-restart-job-0', image: 'agent-image',
    } as any, {
      admission: fixture.admission, state: fixture.state, ownerKey: 'restart-job#0', signal: interrupted.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.runtime.start).not.toHaveBeenCalled();

    let dispatchedIdentity: Record<string, unknown> | undefined;
    const dispatcher = new RecoveredAgentTaskDispatcher({
      getJob: async() => job,
      ensureTaskAbortSignal: () => new AbortController().signal,
    }, async(current, taskIndex) => {
      const task = current.tasks[taskIndex];
      const id = await createAgentContainer(fixture.runtime as any, {
        name: 'sulla-agent-restart-job-0', image: 'agent-image',
        labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': current.jobId, 'com.sulla.task-index': String(taskIndex), 'com.sulla.thread-id': task.threadId! },
      } as any, {
        admission: fixture.admission, state: fixture.state, ownerKey: 'restart-job#0',
      });
      await fixture.runtime.start(id);
      dispatchedIdentity = {
        brief: task.prompt, contract: task.contract, threadId: task.threadId, generation: task.generation,
      };
    });

    await expect(dispatcher.dispatchIfRunning(job, 0, async() => undefined, { threadId: 'restart-thread', generation: 7 })).resolves.toBe(true);
    expect(fixture.runtime.start).toHaveBeenCalledTimes(1);
    expect(dispatchedIdentity).toEqual({ brief: 'the original brief', contract: job.tasks[0].contract, threadId: 'restart-thread', generation: 7 });
  });
});
