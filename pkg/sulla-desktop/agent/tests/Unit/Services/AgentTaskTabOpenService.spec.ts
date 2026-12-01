// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentTaskTabMetadataProjector } from '../../../services/AgentTaskTabMetadataProjector';
import { AgentTaskTabOpenService } from '../../../services/AgentTaskTabOpenService';
import { ArchivedAgentThreadTabOpener } from '../../../services/ArchivedAgentThreadTabOpener';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';

function jobWithTaskStatus(status: AgentJobTask['status']): AgentJob {
  const jobStatus: AgentJob['status'] = status === 'completed' ? 'completed' : status === 'stopped' ? 'stopped' : 'failed';
  return {
    jobId: 'job-1', status: jobStatus, createdAt: 100, finishedAt: 200, taskCount: 1, results: [],
    parentThreadId: 'parent-thread', visibility: 'hidden',
    tasks: [{
      agentId: 'codex-sol-worker', label: 'Worker', prompt: 'brief', status,
      threadId: 'worker-thread', startedAt: 110, finishedAt: 200, returnedAt: 200, promotedToTab: false,
    }],
  } as AgentJob;
}

describe('AgentTaskTabOpenService', () => {
  it.each(['completed', 'error', 'stopped', 'lost'] as const)(
    'opens a %s task through the view path without changing job state', async status => {
      // risk: viewing a terminal task must not restart it or mutate durable job state.
      const job = jobWithTaskStatus(status);
      const before = structuredClone(job);
      const openHiddenTaskTab = vi.fn(() => true);
      const service = new AgentTaskTabOpenService({ getJob: async() => job, openHiddenTaskTab });

      await expect(service.open(job.jobId, 0)).resolves.toBe(true);

      expect(openHiddenTaskTab).toHaveBeenCalledWith(job, 0, true);
      expect(job).toEqual(before);
    },
  );

  it('requires a durable thread id and an in-range task index', async() => {
    // risk: a task without its own history must not create an empty chat tab.
    const job = jobWithTaskStatus('completed');
    job.tasks[0].threadId = undefined;
    const openHiddenTaskTab = vi.fn(() => true);
    const service = new AgentTaskTabOpenService({ getJob: async() => job, openHiddenTaskTab });

    await expect(service.open(job.jobId, 0)).resolves.toBe(false);
    await expect(service.open(job.jobId, -1)).resolves.toBe(false);
    await expect(service.open(job.jobId, 1)).resolves.toBe(false);
    expect(openHiddenTaskTab).not.toHaveBeenCalled();
  });

  it('coalesces concurrent opens for one contract id', async() => {
    // risk: two fast clicks must not dispatch duplicate open commands or create two tabs.
    const job = jobWithTaskStatus('running');
    let finishOpen!: (result: boolean) => void;
    const pendingOpen = new Promise<boolean>(resolve => { finishOpen = resolve; });
    const openHiddenTaskTab = vi.fn(() => pendingOpen);
    const getJob = vi.fn(async() => job);
    const service = new AgentTaskTabOpenService({ getJob, openHiddenTaskTab });

    const first = service.open(job.jobId, 0);
    const second = service.open(job.jobId, 0);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(openHiddenTaskTab).toHaveBeenCalledTimes(1);
    expect(getJob).toHaveBeenCalledTimes(1);
    finishOpen(true);
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  });
});

describe('AgentTaskTabMetadataProjector', () => {
  it('projects terminal status and finish time into a read-only note', () => {
    // risk: finished tabs must be read-only and accurately identify the durable terminal state.
    const projector = new AgentTaskTabMetadataProjector(() => 'Nov 30, 2026 at 4:00 PM');
    const metadata = projector.fromJob(jobWithTaskStatus('error'), 0);

    expect(metadata).toMatchObject({
      jobId: 'job-1', taskIndex: 0, status: 'error', finishedAt: new Date(200).toISOString(),
      readOnly: true, finishNote: 'This agent finished error at Nov 30, 2026 at 4:00 PM',
    });
  });

  it('keeps live task metadata steerable and without a finish note', () => {
    // risk: opening a running worker must not incorrectly disable steering.
    const job = jobWithTaskStatus('running');
    job.status = 'running';
    job.finishedAt = null;
    job.tasks[0].finishedAt = undefined;
    const metadata = new AgentTaskTabMetadataProjector().fromJob(job, 0);

    expect(metadata).toMatchObject({ status: 'running', finishedAt: null, readOnly: false, finishNote: null });
  });
});

describe('ArchivedAgentThreadTabOpener', () => {
  it('dispatches the retained thread as a focused read-only tab without a job contract', () => {
    // risk: opening an expired job must not fabricate a runnable task or allow steering.
    const send = vi.fn((_payload: Record<string, unknown>) => true);
    const opener = new ArchivedAgentThreadTabOpener({ send });

    expect(opener.open(' old-thread ', 'agent-x', 'Old agent')).toBe(true);
    const payload = send.mock.calls[0][0];
    expect(payload).toMatchObject({
      command: 'open-agent-chat-tab', threadId: 'old-thread', agentId: 'agent-x',
      contractId: 'thread:old-thread', focus: true, readOnly: true, finishNote: null,
    });
    expect(payload.jobId).toBeUndefined();
    expect(payload.taskIndex).toBeUndefined();
  });
});
