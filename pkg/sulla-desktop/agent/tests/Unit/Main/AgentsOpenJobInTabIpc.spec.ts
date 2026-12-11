// SPDX-License-Identifier: GPL-2.0-or-later
// The IPC opener must display persisted finished child threads without changing
// promotion state, while live tasks retain the existing promotion behavior.
import { describe, expect, it, vi } from 'vitest';

import { AgentStateService, type AgentStateStore } from '@pkg/agent/app/Services/AgentStateService';
import type { AgentJob } from '@pkg/agent/tools/agents/jobRegistry';
import { AgentJobTaskTabOpener } from '@pkg/agent/app/Services/AgentJobTaskTabOpener';

class InMemoryAgentStateStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  constructor(job: AgentJob) { this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { return [...this.durable.values()].map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> { const job = this.durable.get(jobId); return job ? structuredClone(job) : undefined; }
  async jobsForList(): Promise<AgentJob[]> { return this.allJobs(); }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = this.durable.get(jobId); return job ? [structuredClone(job)] : []; }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true; }
}

function task(status: AgentJob['tasks'][number]['status'], threadId?: string): AgentJob['tasks'][number] {
  return { agentId: 'worker', label: 'Worker', prompt: 'work', status, threadId, depth: 1, startedAt: 1 };
}

function opener(job: AgentJob) {
  const states = new AgentStateService(new InMemoryAgentStateStore(job), { jobs: new Map() }, () => 50_000);
  const openHiddenTaskTab = vi.fn(() => true);
  const markTaskPromoted = vi.fn(async() => undefined);
  return { subject: new AgentJobTaskTabOpener(states, openHiddenTaskTab, markTaskPromoted), openHiddenTaskTab, markTaskPromoted };
}

const job = (worker: AgentJob['tasks'][number]): AgentJob => ({
  jobId: 'job-1', parentThreadId: 'parent-1', status: 'completed', createdAt: 0, finishedAt: 1,
  taskCount: 1, tasks: [worker], results: [],
});

describe('agents:open-job-in-tab task opener', () => {
  it('opens a finished task through its existing thread without marking it promoted', async() => {
    const fixture = opener(job(task('completed', 'worker-thread')));

    await expect(fixture.subject.open('job-1', 'parent-1', 0)).resolves.toBe(true);

    expect(fixture.openHiddenTaskTab).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job-1' }), 0, true);
    expect(fixture.markTaskPromoted).not.toHaveBeenCalled();
  });

  it('opens a live task and records its promotion', async() => {
    const fixture = opener({ ...job(task('running', 'worker-thread')), status: 'running', finishedAt: null });

    await expect(fixture.subject.open('job-1', 'parent-1', 0)).resolves.toBe(true);

    expect(fixture.openHiddenTaskTab).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job-1' }), 0, true);
    expect(fixture.markTaskPromoted).toHaveBeenCalledWith('job-1', 0);
  });

  it('refuses a mismatched parent or a task without a thread', async() => {
    const fixture = opener(job(task('completed')));

    await expect(fixture.subject.open('job-1', 'other-parent', 0)).resolves.toBe(false);
    await expect(fixture.subject.open('job-1', 'parent-1', 0)).resolves.toBe(false);

    expect(fixture.openHiddenTaskTab).not.toHaveBeenCalled();
    expect(fixture.markTaskPromoted).not.toHaveBeenCalled();
  });
});
