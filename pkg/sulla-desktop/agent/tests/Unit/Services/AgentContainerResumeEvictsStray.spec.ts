// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A resuming manager is never failed because a stray copy of its own container is running; exactly one copy survives.
// Asked: 2026-12-16 · Source: Coding Manager brief for epic/manager-double-resume (PR #4022), Jonathon's request via the Product Owner
// Catches: resume throwing AgentContainerAlreadyRunningError, or the stray copy left running next to the owner's.

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerWorkspaceRecovery } from '../../../services/AgentContainerWorkspaceRecovery';

const labels = {
  'com.sulla.workload': 'agent', 'com.sulla.launch-kind': 'delegated', 'com.sulla.workspace-mode': 'container-local-v1',
  'com.sulla.job-id': 'job', 'com.sulla.task-index': '0', 'com.sulla.thread-id': 'thread',
  'com.sulla.subject': 'subject', 'com.sulla.device-id': 'device', 'com.sulla.agent-id': 'agent',
  'com.sulla.org-id': '', 'com.sulla.capability-jti': 'lease-id',
};
const identity = { jobId: 'job', taskIndex: 0, threadId: 'thread', subject: 'subject', deviceId: 'device', launchKind: 'delegated' as const, agentId: 'agent' };

describe('resume finds its own container running', () => {
  it('lets the owner evict the stray copy so the resume lookup succeeds and nothing is left running', async() => {
    // risk: five managers died with "cannot be resumed twice" while the stray copy kept running
    const strayId = 's'.repeat(64);
    const running = new Set([strayId]);
    const runtime = {
      list:    async() => (running.has(strayId) || removed.has(strayId) ? [{ ID: strayId }] : []),
      inspect: async(id: string) => {
        if (removed.has(id)) throw new Error('No such container');
        return {
          Id: strayId, Name: '/sulla-agent-job-0-stray', Created: '2026-12-16T05:44:52Z',
          State: { Running: running.has(strayId), Status: running.has(strayId) ? 'running' : 'exited', Restarting: false },
          Config: { Labels: labels, WorkingDir: '/workspace' }, HostConfig: { Binds: [], Tmpfs: {} }, Mounts: [],
        };
      },
      stop:   vi.fn(async(id: string) => { running.delete(id) }),
      kill:   vi.fn(async(id: string) => { running.delete(id) }),
      remove: vi.fn(async(id: string) => { running.delete(id); removed.add(id) }),
      start:  vi.fn(async() => {}),
    } as any;
    const removed = new Set<string>();
    const recovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, { warn: vi.fn() });

    // The owner (the spawn_agent runner) evicts running duplicates before it looks for its retained workspace.
    const evicted = await (recovery as any).evictRunningDuplicates?.(identity);
    const outcome = await recovery.find(identity).then(retained => ({ retained }), error => ({ error }));

    expect((outcome as any).error, 'the resume lookup must not throw AgentContainerAlreadyRunningError').toBeUndefined();
    expect(running.has(strayId), 'no stray copy may be left running').toBe(false);
    expect(evicted).toHaveLength(1);
  });

  it('leaves an exited (retained) container alone so the owner resumes its own checkout', async() => {
    // risk: eviction removing the very workspace the owner is about to resume
    const exited = {
      Id: 'e'.repeat(64), Name: '/sulla-agent-job-0-own', Created: '2026-12-16T05:00:00Z',
      State: { Running: false, Status: 'exited', Restarting: false },
      Config: { Labels: labels, WorkingDir: '/workspace' }, HostConfig: { Binds: [], Tmpfs: {} }, Mounts: [],
    };
    const remove = vi.fn(async() => {});
    const runtime = { list: async() => [{ ID: exited.Id }], inspect: async() => exited, remove, stop: vi.fn(), kill: vi.fn(), start: vi.fn() } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, { warn: vi.fn() });

    await (recovery as any).evictRunningDuplicates?.(identity);

    expect(remove).not.toHaveBeenCalled();
  });
});
