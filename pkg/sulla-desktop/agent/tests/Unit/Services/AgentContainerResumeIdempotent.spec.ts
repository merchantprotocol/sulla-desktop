// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story S2 — "Managers survive double wake-ups" (Jonathon, 2026-12-15/16, via the Product Owner):
// if a resume finds the same job/task's container already running, the task is not failed;
// exactly one copy survives (the stray is stopped, or the running one is adopted).

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerAlreadyRunningError, AgentContainerWorkspaceRecovery } from '../../../services/AgentContainerWorkspaceRecovery';

const labels = {
  'com.sulla.workload': 'agent', 'com.sulla.launch-kind': 'delegated', 'com.sulla.workspace-mode': 'container-local-v1',
  'com.sulla.job-id': 'job', 'com.sulla.task-index': '0', 'com.sulla.thread-id': 'thread',
  'com.sulla.subject': 'subject', 'com.sulla.device-id': 'device', 'com.sulla.agent-id': 'agent',
  'com.sulla.org-id': '', 'com.sulla.capability-jti': 'lease-id',
};
const identity = { jobId: 'job', taskIndex: 0, threadId: 'thread', subject: 'subject', deviceId: 'device', launchKind: 'delegated' as const, agentId: 'agent' };

describe('resume finds the same task already running (S2)', () => {
  // Story S2 · asked 2026-12-15/16 by Jonathon via Product Owner · "Managers survive double wake-ups"
  it('does not fail the resume and leaves exactly one copy: stray stopped or the running one adopted', async() => {
    // risk: the double-wake crash — task marked error ("cannot be resumed twice") while the stray copy keeps working
    const strayId = 's'.repeat(64);
    const running = new Set([strayId]);
    const runtime = {
      list: async() => [{ ID: strayId }],
      inspect: async() => ({
        Id: strayId, Name: '/sulla-agent-job-0-stray', Created: '2026-12-16T05:44:52Z',
        State: { Running: running.has(strayId), Status: running.has(strayId) ? 'running' : 'exited', Restarting: false },
        Config: { Labels: labels, WorkingDir: '/workspace' }, HostConfig: { Binds: [], Tmpfs: {} }, Mounts: [],
      }),
      stop: vi.fn(async(id: string) => { running.delete(id) }),
      kill: vi.fn(async(id: string) => { running.delete(id) }),
      remove: vi.fn(async(id: string) => { running.delete(id) }),
      start: vi.fn(async() => {}),
    } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, { warn: vi.fn() });

    // The owner's resume sequence (AgentContainerLauncher): look up, and on a running match evict the stray then look up again.
    const lookup = () => recovery.findForResume(identity, [], 'notice');
    const outcome = await lookup().catch(async(error) => {
      if (!(error instanceof AgentContainerAlreadyRunningError)) throw error;
      await (recovery as any).evictRunningDuplicates?.(identity);
      return lookup();
    }).then(retained => ({ retained }), error => ({ error }));

    expect((outcome as any).error, 'resume must not throw AgentContainerAlreadyRunningError').toBeUndefined();
    const adopted = (outcome as any).retained?.id === strayId;
    const stopped = !running.has(strayId);
    expect(adopted || stopped, 'the stray copy must be adopted or stopped, never left running beside a new one').toBe(true);
  });
});
