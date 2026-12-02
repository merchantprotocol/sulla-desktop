// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import { acquireAgentContainerNameLease, assertAgentContainerCapabilityFresh, createAgentContainer, GuestDockerRuntimeDriver, prepareAgentContainerWorkspace, removeAgentContainer, retireLegacyConversationContainer, startAgentContainerWithFreshCapability } from '../../../services/AgentContainerLauncher';
import { ContainerSlotDiskFloorDeferred } from '@pkg/backend/sullaRuntime/ContainerSlotGate';

const spec = { name: 'sulla-agent-chat-test-0', image: 'agent-image' } as any;
const oldId = 'a'.repeat(64);
const cleanupCommand = ['exec', '--', 'sh', '-c', expect.stringContaining('/var/lib/sulla/files-fuse/actors/$1'), 'sh', oldId];
const birthForTest = () => ({
  admission: {
    acquire: vi.fn(async() => ({ reservationId: 'test-reservation' })),
    dispatchWithDiskFloor: vi.fn(async(signal, assertFresh, dispatch) => {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      assertFresh?.();
      return await dispatch();
    }),
    bindContainer: vi.fn(async() => {}),
    release: vi.fn(async() => {}),
    releaseContainerReservation: vi.fn(async() => {}),
  },
  state: { metadata: {} }, ownerKey: 'launcher-test#0',
}) as any;
beforeEach(() => guestCommands.mockClear());

describe('createAgentContainer', () => {
  it('lists complete Docker IDs so a newly bound container replaces its reservation', async() => {
    // risk: count cap — truncated inventory IDs do not match create's full ID and double-charge one container.
    const fullId = 'a'.repeat(64);
    const runGuestExec = vi.fn().mockResolvedValue({ stdout: `${ fullId }\n`, stderr: '' });
    const runtime = new GuestDockerRuntimeDriver(runGuestExec as any);

    await expect(runtime.listAgentContainerIds()).resolves.toEqual([fullId]);
    expect(runGuestExec).toHaveBeenCalledExactlyOnceWith([
      'docker', 'ps', '--quiet', '--no-trunc', '--filter', 'label=com.sulla.workload=agent',
    ], undefined, { timeoutMs: 5_000 });
  });

  // risk: lifecycle reliability — synchronous guest adapters must not bypass operation timeout handling.
  it('normalizes synchronous guest operation values and throws under the timeout wrapper', async() => {
    const runtime = new GuestDockerRuntimeDriver((() => undefined) as any);
    await expect(runtime.remove('container-id')).resolves.toBeUndefined();

    const throwingRuntime = new GuestDockerRuntimeDriver((() => { throw new Error('synchronous guest failure') }) as any);
    await expect(throwingRuntime.remove('container-id')).rejects.toThrow('synchronous guest failure');
  });

  // risk: slot lease — a stalled Docker inspection in the conflict-retry path must not hold the same-name lease forever.
  it('bounds a hung Docker inspect before retrying a name conflict', async() => {
    vi.useFakeTimers();
    try {
      const runGuestExec = vi.fn(() => new Promise<{ stdout: string; stderr: string }>(() => {}));
      const runtime = new GuestDockerRuntimeDriver(runGuestExec as any);
      const inspection = runtime.inspect(spec.name);
      const rejected = expect(inspection).rejects.toMatchObject({ name: 'AgentLaunchError', retryable: true });
      await vi.advanceTimersByTimeAsync(15_000);

      await rejected;
      expect(runGuestExec).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers() }
  });

  it('removes an untracked owned container and retries a name conflict once', async() => {
    // risk: stale --rm cleanup race leaves every new chat turn failing with Docker Conflict
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. The container name is already in use')).mockResolvedValueOnce('new-id'),
      inspect: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ Id: oldId, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn().mockResolvedValue(undefined),
    } as any;
    await expect(createAgentContainer(runtime, spec, birthForTest())).resolves.toBe('new-id');
    expect(runtime.remove).toHaveBeenCalledExactlyOnceWith(oldId);
    expect(guestCommands).toHaveBeenCalledExactlyOnceWith(cleanupCommand);
    expect(runtime.remove.mock.invocationCallOrder[0]).toBeLessThan(guestCommands.mock.invocationCallOrder[0]);
    expect(guestCommands.mock.invocationCallOrder[0]).toBeLessThan(runtime.create.mock.invocationCallOrder[1]);
    expect(runtime.create).toHaveBeenCalledTimes(2);
  });

  it('does not remove a container owned by a live lifecycle', async() => {
    // risk: concurrent chat launch deletes the active lifecycle container and kills its turn
    const runtime = {
      create: vi.fn().mockResolvedValueOnce('live-id').mockRejectedValueOnce(new Error('Conflict. name already in use')),
      inspect: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ Id: 'live-id', State: { Running: true }, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn(),
    } as any;
    await createAgentContainer(runtime, { ...spec, name: 'sulla-agent-chat-live-test-0' }, birthForTest());
    await expect(createAgentContainer(runtime, { ...spec, name: 'sulla-agent-chat-live-test-0' }, birthForTest()))
      .rejects.toMatchObject({ name: 'AgentLaunchError', message: expect.stringMatching(/already using/) });
    expect(runtime.inspect).toHaveBeenCalledTimes(2);
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('never replaces an untracked container whose durable task identity differs', async() => {
    const runtime = {
      create:  vi.fn().mockRejectedValueOnce(new Error('Conflict. name already in use')),
      inspect: vi.fn().mockResolvedValue({ Id: 'other-id', State: { Running: true }, Config: { Labels: {
        'com.sulla.workload': 'agent', 'com.sulla.job-id': 'other-job', 'com.sulla.task-index': '0', 'com.sulla.thread-id': 'other-thread',
      } } }),
      remove: vi.fn(),
    } as any;
    await expect(createAgentContainer(runtime, { ...spec, name: 'sulla-agent-chat-other-task-0', labels: {
      'com.sulla.workload': 'agent', 'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0', 'com.sulla.thread-id': 'thread-1',
    } }, birthForTest())).rejects.toMatchObject({ name: 'AgentLaunchError', message: expect.stringMatching(/safely replace/) });
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('replaces a tracked container that is exited instead of treating it as live', async() => {
    // risk: a dead container permanently blocks new turns for its thread
    const name = 'sulla-agent-chat-exited-test-0';
    const runtime = {
      create: vi.fn().mockResolvedValueOnce('old-id').mockRejectedValueOnce(new Error('Conflict. name already in use'))
        .mockResolvedValueOnce('replacement-id'),
      inspect: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ Id: 'old-id', State: { Running: false, Restarting: false }, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn().mockResolvedValue(undefined),
    } as any;
    await createAgentContainer(runtime, { ...spec, name }, birthForTest());
    await expect(createAgentContainer(runtime, { ...spec, name }, birthForTest())).resolves.toBe('replacement-id');
    expect(runtime.inspect).toHaveBeenCalledTimes(3);
    expect(runtime.remove).toHaveBeenCalledTimes(1);
    expect(runtime.create).toHaveBeenCalledTimes(3);
  });

  it('clears the live-name marker even when container removal fails', async() => {
    // risk: a transient cleanup failure makes every later turn fail until app restart
    const name = 'sulla-agent-chat-remove-failure-test-0';
    const runtime = {
      create: vi.fn().mockResolvedValueOnce('live-id').mockResolvedValueOnce('replacement-id'),
      inspect: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ Id: 'live-id', State: { Running: true }, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn().mockRejectedValueOnce(new Error('temporary runtime failure')).mockResolvedValueOnce(undefined),
    } as any;
    await createAgentContainer(runtime, { ...spec, name }, birthForTest());
    await expect(removeAgentContainer(runtime, 'live-id', name, 'test', 'test')).rejects.toThrow('temporary runtime failure');
    await expect(createAgentContainer(runtime, { ...spec, name }, birthForTest())).resolves.toBe('replacement-id');
    expect(runtime.inspect).toHaveBeenCalledTimes(2);
    expect(runtime.create).toHaveBeenCalledTimes(2);
  });

  it('preserves AbortError when a same-name retry is cancelled', async() => {
    // risk: cancellation — retry wrapping must not convert a caller stop into a retryable launch failure.
    const name = 'sulla-agent-chat-aborted-replacement-0';
    const abort = Object.assign(new Error('caller stopped'), { name: 'AbortError' });
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. name already in use')).mockRejectedValueOnce(abort),
      inspect: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ Id: 'old-id', Name: `/${ name }`, State: { Running: false, Restarting: false }, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn().mockResolvedValue(undefined),
    } as any;

    await expect(createAgentContainer(runtime, { ...spec, name }, birthForTest())).rejects.toBe(abort);
  });

  // risk: token freshness — a conflict retry must not release and requeue its slot after spec credentials were minted.
  it('retains the admitted slot across a delayed create-conflict retry', async() => {
    const name = 'sulla-agent-chat-delayed-conflict-0';
    const grant = { reservationId: 'held-slot' };
    const admission = {
      acquire: vi.fn(async() => grant),
      dispatchWithDiskFloor: birthForTest().admission.dispatchWithDiskFloor,
      bindContainer: vi.fn(async() => {}),
      release: vi.fn(async() => {}),
      releaseContainerReservation: vi.fn(async() => {}),
    };
    let finishRemove!: () => void;
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. name already in use')).mockResolvedValueOnce('replacement-id'),
      inspect: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValue({ Id: 'stale-id', Name: `/${ name }`, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn(() => new Promise<void>(resolve => { finishRemove = resolve })),
    } as any;
    let nowMs = Date.now();
    const expiresAt = Math.floor((nowMs + 90_000) / 1000);
    const birth = {
      ...birthForTest(), admission, preAdmittedGrant: grant,
      assertCredentialsFresh: () => assertAgentContainerCapabilityFresh(expiresAt, nowMs),
    } as any;
    const containerSpec = { ...spec, name, env: { SULLA_API_TOKEN: 'issued-after-admission' } };
    const starting = createAgentContainer(runtime, containerSpec, birth);
    await vi.waitFor(() => expect(runtime.remove).toHaveBeenCalledOnce());
    expect(admission.acquire).not.toHaveBeenCalled();
    expect(admission.release).not.toHaveBeenCalled();

    nowMs += 31_000;
    finishRemove();
    await expect(starting).rejects.toMatchObject({
      name: 'AgentLaunchError', retryable: true, message: expect.stringMatching(/credentials are about to expire/),
    });
    expect(admission.acquire).not.toHaveBeenCalled();
    expect(admission.release).not.toHaveBeenCalled();
    expect(runtime.create).toHaveBeenCalledTimes(1);
  });

  // risk: credential egress — a delayed conflict retry may never boot with a token inside the 60-second safety margin.
  it('does not invoke Docker start after a conflict retry consumes the credential safety margin', async() => {
    let nowMs = Date.now();
    const expiresAt = Math.floor((nowMs + 90_000) / 1000);
    const start = vi.fn(async() => {});
    nowMs += 31_000;

    await expect(startAgentContainerWithFreshCapability(
      () => assertAgentContainerCapabilityFresh(expiresAt, nowMs), start,
    )).rejects.toMatchObject({ name: 'AgentLaunchError', retryable: true });
    expect(start).not.toHaveBeenCalled();
  });

  // risk: disk safety/capacity leak — a low-disk conflict retry must leave no second create, release its name lease and count reservation, then expose cancellable admission queueing.
  it('defers a low-disk conflict retry outside the name lease and unlinks a canceled queued child', async() => {
    const name = 'sulla-agent-chat-conflict-disk-deferred-0';
    const grant = { reservationId: 'held-slot' };
    const parentState = { metadata: { id: 'live-parent' } };
    const abort = new AbortController();
    let calls = 0;
    const admission = {
      acquire: vi.fn((_owner: string, state: unknown, signal?: AbortSignal) => new Promise((_resolve, reject) => {
        expect(state).toBe(parentState);
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })), { once: true });
      })),
      dispatchWithDiskFloor: vi.fn(async(_signal: AbortSignal | undefined, _assert: (() => void) | undefined, dispatch: () => unknown) => {
        calls++;
        if (calls === 2) throw new ContainerSlotDiskFloorDeferred('VM disk below floor (2.50 GB free)');
        return await dispatch();
      }),
      bindContainer: vi.fn(async() => {}),
      release: vi.fn(async() => {}),
      releaseContainerReservation: vi.fn(async() => {}),
    } as any;
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. name already in use')),
      inspect: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
    } as any;
    const birth = {
      ...birthForTest(), admission, parentState, preAdmittedGrant: grant, signal: abort.signal,
      ownerKey: 'child-task#0', incumbentRetired: true,
    } as any;

    const pending = createAgentContainer(runtime, { ...spec, name }, birth);
    await vi.waitFor(() => expect(admission.acquire).toHaveBeenCalledOnce());
    const releaseOtherBirth = await acquireAgentContainerNameLease(name);
    releaseOtherBirth();
    abort.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    expect(runtime.create).toHaveBeenCalledOnce();
    expect(admission.release).toHaveBeenCalledExactlyOnceWith(grant.reservationId);
    expect(admission.acquire).toHaveBeenCalledExactlyOnceWith('child-task#0', parentState, abort.signal, undefined, undefined);
  });

  // risk: lifecycle ownership — a concurrent birth must not remove a same-name container between create and start.
  it('holds the same-name lease through start and does not treat an owned created container as abandoned', async() => {
    const name = 'sulla-agent-chat-created-owner-0';
    const releaseName = await acquireAgentContainerNameLease(name);
    let finishCreate!: (id: string) => void;
    const runtime = {
      create: vi.fn(() => new Promise<string>(resolve => { finishCreate = resolve })),
      inspect: vi.fn().mockResolvedValue({ Id: 'first-id', Name: `/${ name }`, State: { Running: false, Status: 'created' }, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn().mockResolvedValue(undefined),
    } as any;
    const firstBirth = { ...birthForTest(), nameLeaseHeld: true, incumbentRetired: true };
    const first = createAgentContainer(runtime, { ...spec, name }, firstBirth);
    await vi.waitFor(() => expect(runtime.create).toHaveBeenCalledOnce());
    const second = createAgentContainer(runtime, { ...spec, name }, birthForTest());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(runtime.inspect).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();

    finishCreate('first-id');
    await expect(first).resolves.toBe('first-id');
    releaseName();
    await expect(second).rejects.toMatchObject({ name: 'AgentLaunchError' });
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  // risk: stale cleanup ownership — cleanup for an old Docker ID must not erase its same-name replacement.
  it('does not let old cleanup clear a newer same-name owner', async() => {
    const name = 'sulla-agent-chat-generation-owner-0';
    let finishRemove!: () => void;
    let createNumber = 0;
    const runtime = {
      create: vi.fn(async() => `container-${ ++createNumber }`),
      inspect: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ Id: 'container-2', Name: `/${ name }`, State: { Running: true, Status: 'running' }, Config: { Labels: { 'com.sulla.workload': 'agent' } } }),
      remove: vi.fn(() => new Promise<void>(resolve => { finishRemove = resolve })),
    } as any;
    await expect(createAgentContainer(runtime, { ...spec, name }, birthForTest())).resolves.toBe('container-1');
    const oldCleanup = removeAgentContainer(runtime, 'container-1', name, 'test-old-cleanup', 'test');
    await expect(createAgentContainer(runtime, { ...spec, name }, birthForTest())).resolves.toBe('container-2');
    finishRemove();
    await oldCleanup;

    await expect(createAgentContainer(runtime, { ...spec, name }, birthForTest()))
      .rejects.toMatchObject({ name: 'AgentLaunchError', message: expect.stringMatching(/already using/) });
    expect(runtime.remove).toHaveBeenCalledExactlyOnceWith('container-1');
  });
});

describe('retireLegacyConversationContainer', () => {
  const job = 'chat-legacy-thread';
  const name = `sulla-agent-${ job }-0`;
  const required = { 'com.sulla.workload': 'agent', 'com.sulla.job-id': job, 'com.sulla.task-index': '0' };
  const runtimeFor = (labels: Record<string, string> = required, actualName = name) => ({
    create: vi.fn().mockResolvedValue('live-id'),
    inspect: vi.fn().mockResolvedValue({ Id: oldId, Name: `/${ actualName }`, Config: { Labels: labels } }),
    remove: vi.fn().mockResolvedValue(undefined),
  });

  it('retires the exact upgrade-era container when optional identity labels were absent', async() => {
    const runtime = runtimeFor();
    await expect(retireLegacyConversationContainer(runtime as any, job, 'legacy-thread', 'subject', 'device')).resolves.toBeUndefined();
    expect(runtime.inspect).toHaveBeenCalledExactlyOnceWith(name);
    expect(runtime.remove).toHaveBeenCalledExactlyOnceWith(oldId);
    expect(guestCommands).toHaveBeenCalledExactlyOnceWith(cleanupCommand);
  });

  it.each(['com.sulla.thread-id', 'com.sulla.device-id', 'com.sulla.subject', 'com.sulla.job-id', 'com.sulla.task-index', 'com.sulla.workload'])('rejects a present mismatch in %s', async(label) => {
    const runtime = runtimeFor({ ...required, [label]: 'unrelated' });
    await expect(retireLegacyConversationContainer(runtime as any, job, 'legacy-thread', 'subject', 'device'))
      .rejects.toMatchObject({ name: 'AgentLaunchError', retryable: false });
    expect(runtime.remove).not.toHaveBeenCalled();
    expect(guestCommands).not.toHaveBeenCalled();
  });

  it('rejects a returned container with a different name', async() => {
    const runtime = runtimeFor(required, 'different-name');
    await expect(retireLegacyConversationContainer(runtime as any, job, 'legacy-thread', 'subject', 'device'))
      .rejects.toMatchObject({ name: 'AgentLaunchError', retryable: false });
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('retries a legacy name currently owned by a live Desktop lifecycle', async() => {
    const runtime = runtimeFor();
    runtime.inspect.mockResolvedValueOnce(undefined);
    await createAgentContainer(runtime as any, { ...spec, name }, birthForTest());
    try {
      await expect(retireLegacyConversationContainer(runtime as any, job, 'legacy-thread', 'subject', 'device'))
        .rejects.toMatchObject({ name: 'AgentLaunchError', retryable: true });
      expect(runtime.remove).not.toHaveBeenCalled();
      expect(guestCommands).not.toHaveBeenCalled();
    } finally {
      await removeAgentContainer(runtime as any, 'live-id', name, 'test', 'test');
    }
  });
});

describe('prepareAgentContainerWorkspace', () => {
  const identity = {
    jobId:     'job-1',
    taskIndex: 3,
    threadId:  'worker-thread',
    subject:   'subject',
    deviceId:  'device',
    agentId:   'builder',
    orgId:     'org',
  };

  it('revokes the stale persona lease and removes its Files actor before creating the new chat persona', async() => {
    const { redisClient } = await import('../../../database/RedisClient');
    const revoke = vi.spyOn(redisClient, 'set').mockResolvedValue('OK');
    const name = 'sulla-agent-chat-persona-switch-0';
    const labels = {
      'com.sulla.workload': 'agent', 'com.sulla.job-id': 'chat-persona-switch', 'com.sulla.task-index': '0',
      'com.sulla.thread-id': 'persona-switch', 'com.sulla.subject': 'subject', 'com.sulla.org-id': 'org', 'com.sulla.device-id': 'device',
    };
    const old = { ...labels, 'com.sulla.agent-id': 'persona-a', 'com.sulla.capability-jti': 'old-test-lease' };
    const next = { ...labels, 'com.sulla.agent-id': 'persona-b', 'com.sulla.capability-jti': 'new-test-lease' };
    const runtime = {
      inspect: vi.fn().mockResolvedValueOnce({ Id: oldId, Name: '/' + name, State: { Running: true }, Config: { Labels: old } })
        .mockResolvedValueOnce(undefined),
      create: vi.fn().mockResolvedValueOnce('new-id'),
      remove: vi.fn().mockResolvedValue(undefined),
    } as any;
    try {
      await prepareAgentContainerWorkspace(runtime, 'chat', {
        ...identity, jobId: 'chat-persona-switch', taskIndex: 0, threadId: 'persona-switch', agentId: 'persona-b',
      }, undefined, async() => '/workspace');
      await expect(createAgentContainer(runtime, { ...spec, name, labels: next }, birthForTest())).resolves.toBe('new-id');
      expect(revoke).toHaveBeenCalledExactlyOnceWith('sulla:capability:revoked:old-test-lease', '1', expect.any(Number));
      expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(runtime.remove.mock.invocationCallOrder[0]);
      expect(runtime.remove).toHaveBeenCalledExactlyOnceWith(oldId);
      expect(guestCommands).toHaveBeenCalledExactlyOnceWith(cleanupCommand);
      expect(guestCommands.mock.invocationCallOrder[0]).toBeLessThan(runtime.create.mock.invocationCallOrder[0]);
      expect(runtime.create).toHaveBeenLastCalledWith(expect.objectContaining({ labels: next }));
    } finally {
      revoke.mockRestore();
      await removeAgentContainer(runtime, 'new-id', name, 'test', 'test');
    }
  });

  it('retires legacy and job-scoped survivors before reopening the durable workspace', async() => {
    const events: string[] = [];
    const runtime = {
      inspect: vi.fn((name: string) => {
        events.push(`inspect:${ name }`);
        const jobId = name === 'sulla-agent-chat-worker-thread-0' ? 'chat-worker-thread' : 'job-1';
        const taskIndex = name.endsWith('-0') ? '0' : '3';
        return {
          Id:     `${ taskIndex }`.repeat(64),
          Name:   `/${ name }`,
          Config: {
            Labels: {
              'com.sulla.workload':   'agent',
              'com.sulla.job-id':     jobId,
              'com.sulla.task-index': taskIndex,
              'com.sulla.thread-id':  'worker-thread',
              'com.sulla.subject':    'subject',
              'com.sulla.device-id':  'device',
              'com.sulla.agent-id':   'builder',
              'com.sulla.org-id':     'org',
            },
          },
        };
      }),
      remove: vi.fn((id: string) => { events.push(`remove:${ id[0] }`); return Promise.resolve(); }),
    } as any;

    await expect(prepareAgentContainerWorkspace(runtime, 'delegated', identity, 'chat-worker-thread', () => {
      events.push('prepare');
      return Promise.resolve('/durable/workspace');
    })).resolves.toBe('/durable/workspace');

    expect(events).toEqual([
      'inspect:sulla-agent-chat-worker-thread-0', 'remove:0',
      'inspect:sulla-agent-job-1-3', 'remove:3',
      'prepare',
    ]);
    expect(guestCommands).toHaveBeenCalledTimes(2);
  });

  it('leaves the workspace untouched when a stale container identity does not match', async() => {
    const prepare = vi.fn();
    const runtime = {
      inspect: vi.fn((name: string) => ({
        Id:     oldId,
        Name:   `/${ name }`,
        Config: {
          Labels: {
            'com.sulla.workload':   'agent',
            'com.sulla.job-id':     'another-job',
            'com.sulla.task-index': '3',
          },
        },
      })),
      remove: vi.fn(),
    } as any;

    await expect(prepareAgentContainerWorkspace(runtime, 'delegated', identity, undefined, prepare))
      .rejects.toMatchObject({ name: 'AgentLaunchError', retryable: false });
    expect(prepare).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();
  });
});
