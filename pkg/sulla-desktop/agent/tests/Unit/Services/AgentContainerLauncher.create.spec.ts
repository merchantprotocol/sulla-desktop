// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } } }));
import { createAgentContainer, prepareAgentContainerWorkspace, removeAgentContainer, retireLegacyConversationContainer, stopAgentContainer } from '../../../services/AgentContainerLauncher';

const spec = { name: 'sulla-agent-chat-test-0-generation', image: 'agent-image', labels: {
  'com.sulla.workload': 'agent', 'com.sulla.job-id': 'chat-test', 'com.sulla.task-index': '0',
  'com.sulla.thread-id': 'thread', 'com.sulla.subject': 'subject', 'com.sulla.device-id': 'device',
} } as any;
const oldId = 'a'.repeat(64);

describe('createAgentContainer', () => {
  it('does not delete a retained container on a name conflict', async() => {
    // risk: retrying a non-terminal job destroys its only container-local checkout
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. The container name is already in use')),
      inspect: vi.fn().mockResolvedValue({ Id: oldId, State: { Running: false, Status: 'exited' }, Config: { Labels: spec.labels } }),
      remove: vi.fn(),
    } as any;
    await expect(createAgentContainer(runtime, spec)).rejects.toMatchObject({
      name: 'AgentLaunchError', retryable: true, message: expect.stringMatching(/retained assistant container/),
    });
    expect(runtime.remove).not.toHaveBeenCalled();
    expect(runtime.create).toHaveBeenCalledExactlyOnceWith(spec);
  });

  it('never uses a same-name container owned by another workload', async() => {
    // risk: a task conflict can accidentally take over a Sulla service container
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. name already in use')),
      inspect: vi.fn().mockResolvedValue({ Id: oldId, Config: { Labels: { 'com.sulla.workload': 'database' } } }),
      remove: vi.fn(),
    } as any;
    await expect(createAgentContainer(runtime, spec)).rejects.toMatchObject({ name: 'AgentLaunchError', retryable: false });
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('does not reuse a generation whose task identity differs', async() => {
    // risk: a colliding generated name exposes another worker's workspace
    const runtime = {
      create: vi.fn().mockRejectedValueOnce(new Error('Conflict. name already in use')),
      inspect: vi.fn().mockResolvedValue({ Id: oldId, Config: { Labels: {
        ...spec.labels, 'com.sulla.job-id': 'other-job',
      } } }),
      remove: vi.fn(),
    } as any;
    await expect(createAgentContainer(runtime, spec)).rejects.toMatchObject({ name: 'AgentLaunchError', retryable: false });
    expect(runtime.remove).not.toHaveBeenCalled();
  });
});

describe('retained worker cleanup', () => {
  it('stops a running worker instead of removing its writable layer', async() => {
    // risk: normal end, abort, idle timeout or shutdown deletes the workspace before 24-hour pruning
    const runtime = {
      inspect: vi.fn().mockResolvedValue({ Id: oldId, State: { Running: true, Status: 'running' } }),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn(),
    } as any;
    await stopAgentContainer(runtime, oldId, spec.name, 'test-close', 'unit-test');
    expect(runtime.stop).toHaveBeenCalledExactlyOnceWith(oldId, 5);
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  // Contract change (PR #3912 review S3): cleanup used to leave a never-started Created container for created-time
  // pruning. It never ran, so its writable layer is empty; startup-failure cleanup now removes it without starting it.
  it('removes a never-started created container during startup-failure cleanup without ever starting it', async() => {
    // risk: storage leak — a refused launch leaves a Created container for 24 h; and cleanup must never run unverified mounts
    const runtime = {
      inspect: vi.fn().mockResolvedValue({ Id: oldId, State: { Running: false, Status: 'created', StartedAt: '0001-01-01T00:00:00Z' } }),
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      remove: vi.fn().mockResolvedValue(undefined),
    } as any;
    await removeAgentContainer(runtime, oldId, spec.name, 'startup-failed', 'unit-test');
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.remove).toHaveBeenCalledExactlyOnceWith(oldId, true);
  });

  it('keeps a created container that reports a real start time', async() => {
    // risk: data loss — a container that did run holds a writable layer that must stay for resume or pruning
    const runtime = {
      inspect: vi.fn().mockResolvedValue({ Id: oldId, State: { Running: false, Status: 'created', StartedAt: '2026-12-10T00:00:00Z' } }),
      start: vi.fn(), stop: vi.fn(), remove: vi.fn(),
    } as any;
    await stopAgentContainer(runtime, oldId, spec.name, 'startup-failed', 'unit-test');
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('leaves an already stopped container in place', async() => {
    // risk: cleanup changes an ended layer that should remain available for resume or pruning
    const runtime = {
      inspect: vi.fn().mockResolvedValue({ Id: oldId, State: { Running: false, Status: 'exited' } }),
      stop: vi.fn(), remove: vi.fn(),
    } as any;
    await stopAgentContainer(runtime, oldId, spec.name, 'already-ended', 'unit-test');
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();
  });
});

describe('legacy container/workspace compatibility', () => {
  const job = 'chat-legacy-thread';
  const name = `sulla-agent-${ job }-0`;
  const labels = { 'com.sulla.workload': 'agent', 'com.sulla.job-id': job, 'com.sulla.task-index': '0' };

  it('validates an upgrade-era name but leaves the retained container untouched', async() => {
    // risk: startup compatibility repair deletes a stopped legacy checkout
    const runtime = {
      inspect: vi.fn().mockResolvedValue({ Id: oldId, Name: `/${ name }`, Config: { Labels: labels } }),
      remove: vi.fn(),
    } as any;
    await expect(retireLegacyConversationContainer(runtime, job, 'thread', 'subject', 'device')).resolves.toBeUndefined();
    expect(runtime.inspect).toHaveBeenCalledExactlyOnceWith(name);
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('rejects a legacy name whose recorded task identity differs', async() => {
    // risk: identity mismatch allows a caller to bind to an unrelated retained container
    const runtime = {
      inspect: vi.fn().mockResolvedValue({ Id: oldId, Name: `/${ name }`, Config: { Labels: { ...labels, 'com.sulla.thread-id': 'other' } } }),
      remove: vi.fn(),
    } as any;
    await expect(retireLegacyConversationContainer(runtime, job, 'thread', 'subject', 'device'))
      .rejects.toMatchObject({ name: 'AgentLaunchError', retryable: false });
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('prepares the requested workspace without removing old generations', async() => {
    // risk: workspace preparation automatically retires an old non-terminal container
    const prepare = vi.fn(async() => '/workspace');
    const runtime = { inspect: vi.fn(), remove: vi.fn() } as any;
    await expect(prepareAgentContainerWorkspace(runtime, 'delegated', {
      jobId: 'job', taskIndex: 0, threadId: 'thread', subject: 'subject', deviceId: 'device',
    }, undefined, prepare)).resolves.toBe('/workspace');
    expect(prepare).toHaveBeenCalledOnce();
    expect(runtime.inspect).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();
  });
});
