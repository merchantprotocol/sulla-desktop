// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import type { AgentStateService } from '../../../app/Services/AgentStateService';
import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

const activeJob: AgentJob = {
  jobId: 'job', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [],
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running' }],
};

describe('AgentStateProjector concurrent reads', () => {
  it('shares one pending history read across windows and starts a fresh read after success', async() => {
    const pending = deferred<AgentJob[]>();
    const jobs = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([]);
    const states = { jobsForProjection: jobs, version: 1 } as unknown as AgentStateService;
    const projector = new AgentStateProjector(states, { latest: async() => null });

    const first = projector.snapshot();
    const others = Array.from({ length: 20 }, () => projector.snapshot());
    expect(jobs).toHaveBeenCalledTimes(1);
    expect(others.every(snapshot => snapshot === first)).toBe(true);
    pending.resolve([]);
    await Promise.all([first, ...others]);

    await projector.snapshot();
    expect(jobs).toHaveBeenCalledTimes(2);
  });

  it('releases a failed snapshot so the next poll can recover', async() => {
    const pending = deferred<AgentJob[]>();
    const jobs = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([]);
    const states = { jobsForProjection: jobs, version: 1 } as unknown as AgentStateService;
    const projector = new AgentStateProjector(states, { latest: async() => null });
    const first = projector.snapshot();
    const second = projector.snapshot();
    const failures = Promise.allSettled([first, second]);
    pending.reject(new Error('temporary database failure'));
    expect((await failures).every(result => result.status === 'rejected')).toBe(true);

    await expect(projector.snapshot()).resolves.toMatchObject({ version: 1, rows: [] });
    expect(jobs).toHaveBeenCalledTimes(2);
  });

  it('captures a shared ordered token before the durable read and advances it on a fresh build', async() => {
    // risk: a durable write can land while the first query waits and old rows can be labeled current.
    const pending = deferred<AgentJob[]>();
    const jobs = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue([]);
    let generation = 1;
    const states = { jobsForProjection: jobs, get version() { return generation; } } as unknown as AgentStateService;
    const projector = new AgentStateProjector(states, { latest: async() => null });

    const first = projector.snapshot();
    const joiner = projector.snapshot();
    expect(joiner).toBe(first);
    expect(jobs).toHaveBeenCalledTimes(1);
    generation = 2;
    pending.resolve([]);

    const [joinedSnapshot, firstSnapshot] = await Promise.all([joiner, first]);
    expect(joinedSnapshot.revision).toEqual({ sourceGeneration: 1, sequence: 1 });
    expect(firstSnapshot.revision).toEqual(joinedSnapshot.revision);
    expect(firstSnapshot.version).toBe(1);

    const fresh = await projector.snapshot();
    expect(fresh.revision).toEqual({ sourceGeneration: 2, sequence: 2 });
    expect(fresh.version).toBe(2);
    expect(jobs).toHaveBeenCalledTimes(2);
  });

  it('keeps the build-start source generation while telemetry waits and exposes a newer following revision', async() => {
    const pendingTelemetry = deferred<null>();
    const latest = vi.fn().mockReturnValueOnce(pendingTelemetry.promise).mockResolvedValue(null);
    const states = { jobsForProjection: vi.fn().mockResolvedValue([activeJob]), version: 1, isLive: () => true };
    const projector = new AgentStateProjector(states as unknown as AgentStateService, { latest });
    const first = projector.snapshot();
    await vi.waitFor(() => expect(latest).toHaveBeenCalledTimes(1));
    states.version = 2;
    expect(projector.snapshot()).toBe(first);
    pendingTelemetry.resolve(null);
    expect((await first).version).toBe(1);
    expect((await first).revision).toEqual({ sourceGeneration: 1, sequence: 1 });

    expect(await projector.snapshot()).toMatchObject({ version: 2, revision: { sourceGeneration: 2, sequence: 2 } });
  });

  it('counts waiting children against the exact validated parent task and excludes stale thread-only matches', async() => {
    // risk: reused thread IDs make unrelated tasks wait or allow a parent to return before its child settles.
    const olderOwner: AgentJob = {
      jobId: 'older-owner', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [],
      parentThreadId: 'older-root', parentIdentityState: 'unbound',
      tasks: [{ agentId: 'manager', label: 'older owner', prompt: 'work', status: 'running', threadId: 'shared-task-thread' }],
    };
    const intendedParent: AgentJob = {
      jobId: 'intended-owner', status: 'running', createdAt: 2, finishedAt: null, taskCount: 2, results: [],
      parentThreadId: 'intended-root', parentIdentityState: 'unbound',
      tasks: [
        { agentId: 'manager', label: 'other task', prompt: 'work', status: 'running', threadId: 'other-task-thread' },
        { agentId: 'manager', label: 'intended task', prompt: 'work', status: 'running', threadId: 'shared-task-thread' },
      ],
    };
    const child: AgentJob = {
      jobId: 'validated-child', status: 'running', createdAt: 3, finishedAt: null, taskCount: 1, results: [],
      parentThreadId: 'shared-task-thread', parentJobId: intendedParent.jobId, parentTaskIndex: 1,
      parentIdentityThreadId: 'shared-task-thread', parentIdentityState: 'validated',
      tasks: [{ agentId: 'worker', label: 'child', prompt: 'work', status: 'running', threadId: 'child-thread' }],
    };
    const staleChild: AgentJob = {
      ...child, jobId: 'stale-child', createdAt: 4, parentJobId: olderOwner.jobId, parentTaskIndex: 0,
      parentIdentityState: 'invalid',
    };
    const states = { jobsForProjection: async() => [olderOwner, intendedParent, child, staleChild], version: 1, isLive: () => true };
    const projector = new AgentStateProjector(states as unknown as AgentStateService, { latest: async() => null });

    const snapshot = await projector.snapshot();

    expect(snapshot.rows.filter(row => row.jobId === olderOwner.jobId).map(row => row.waitingOnChildren)).toEqual([0]);
    expect(snapshot.rows.filter(row => row.jobId === intendedParent.jobId).map(row => row.waitingOnChildren)).toEqual([0, 1]);
  });
});
