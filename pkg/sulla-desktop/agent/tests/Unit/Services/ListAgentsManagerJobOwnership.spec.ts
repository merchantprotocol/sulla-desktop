// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const sources = vi.hoisted(() => ({
  jobs: [] as any[],
  getAllJobs: vi.fn(async() => { throw new Error('unbounded job reads are forbidden') }),
  getLiveJobsForRoster: vi.fn(async() => sources.jobs),
  getAllAgents: vi.fn(async() => []),
}));

vi.mock('@pkg/agent/tools/agents/jobRegistry', () => ({ getAllJobs: sources.getAllJobs, getLiveJobsForRoster: sources.getLiveJobsForRoster }));
vi.mock('@pkg/agent/services/ActiveAgentsRegistry', () => ({
  getActiveAgentsRegistry: () => ({ getAllAgents: sources.getAllAgents }),
}));

import { ListAgentsWorker } from '@pkg/agent/tools/agents/list_agents';

class TestableListAgentsWorker extends ListAgentsWorker {
  run() { return this._validatedCall({}) }
}

describe('list_agents job ownership', () => {
  beforeEach(() => {
    sources.jobs = [];
    sources.getAllJobs.mockClear();
    sources.getLiveJobsForRoster.mockClear();
    sources.getAllJobs.mockRejectedValue(new Error('unbounded job reads are forbidden'));
    sources.getLiveJobsForRoster.mockImplementation(async() => sources.jobs);
    sources.getAllAgents.mockResolvedValue([]);
  });

  it('lists a manager thread without binding it to its child job', async() => {
    // risk: parent chats inherit a child job identity in live-agent lookup results.
    sources.jobs = [{
      jobId: 'child-job', status: 'running', createdAt: 20,
      parentAgentId: 'account-manager', parentThreadId: 'parent-thread',
      tasks: [{ threadId: 'child-thread', label: 'Worker', agentId: 'worker', status: 'running' }],
    }];

    const result = await new TestableListAgentsWorker().run();
    const agents = JSON.parse(result.responseString).agents;
    const manager = agents.find((item: any) => item.threadId === 'parent-thread');
    const child = agents.find((item: any) => item.threadId === 'child-thread');

    expect(manager).toMatchObject({ name: 'Manager account-manager', threadId: 'parent-thread' });
    expect(manager).not.toHaveProperty('jobId');
    expect(child).toMatchObject({ threadId: 'child-thread', jobId: 'child-job' });
    expect(sources.getLiveJobsForRoster).toHaveBeenCalledTimes(1);
    expect(sources.getAllJobs).not.toHaveBeenCalled();
  });

  it('keeps a delegated manager thread bound only to the job task that owns it', async() => {
    // risk: a newer child replaces a delegated tab manager's own job in the roster.
    sources.jobs = [
      {
        jobId: 'manager-own-job', status: 'running', createdAt: 10,
        parentAgentId: 'root-agent', parentThreadId: 'root-thread',
        tasks: [{ threadId: 'manager-thread', label: 'Manager', agentId: 'account-manager', status: 'running' }],
      },
      {
        jobId: 'manager-child-job', status: 'running', createdAt: 20,
        parentAgentId: 'account-manager', parentThreadId: 'manager-thread',
        tasks: [{ threadId: 'leaf-thread', label: 'Leaf', agentId: 'worker', status: 'running' }],
      },
    ];

    const result = await new TestableListAgentsWorker().run();
    const manager = JSON.parse(result.responseString).agents.find((item: any) => item.threadId === 'manager-thread');

    expect(manager).toMatchObject({ threadId: 'manager-thread', jobId: 'manager-own-job' });
    expect(sources.getLiveJobsForRoster).toHaveBeenCalledTimes(1);
  });

  it('lists a dismissed worker while it is still running', async() => {
    // risk: the bounded UI directory drops dismissed-but-live agents before they settle.
    sources.jobs = [{
      jobId: 'dismissed-job', status: 'running', createdAt: 30, dismissedAt: 99,
      parentAgentId: 'account-manager', parentThreadId: 'manager-thread',
      tasks: [{ threadId: 'dismissed-thread', label: 'Dismissed worker', agentId: 'worker', status: 'running', dismissed: true }],
    }];

    const result = await new TestableListAgentsWorker().run();
    const child = JSON.parse(result.responseString).agents.find((item: any) => item.threadId === 'dismissed-thread');

    expect(child).toMatchObject({ jobId: 'dismissed-job', status: 'running' });
    expect(sources.getLiveJobsForRoster).toHaveBeenCalledTimes(1);
    expect(sources.getAllJobs).not.toHaveBeenCalled();
  });
});
