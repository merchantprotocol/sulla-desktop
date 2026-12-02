// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

class QueueProjectionStore implements AgentStateStore {
  constructor(private readonly jobValue: AgentJob) {}

  async job(jobId: string): Promise<AgentJob | undefined> {
    return jobId === this.jobValue.jobId ? this.jobValue : undefined;
  }

  async jobsForList(): Promise<AgentJob[]> { return [this.jobValue]; }
  async jobsForProjection(): Promise<AgentJob[]> { return [this.jobValue]; }
  async insertJob(): Promise<void> {}
  async replaceState(): Promise<void> {}
  async cascadeJobs(): Promise<AgentJob[]> { return []; }
  async replaceStateIfActivityUnchanged(): Promise<boolean> { return false; }
}

class EmptyQueueTelemetry {
  async latest(): Promise<null> { return null; }
}

describe('AgentStateProjector queue position', () => {
  it('projects persisted FIFO position into the renderer status row', async() => {
    // risk: the drawer and Live Agents can show queued work without its durable place in line.
    const queued: AgentJob = {
      jobId: 'queued', status: 'running', createdAt: 1_000, finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
      tasks: [{ agentId: 'worker', label: 'worker', prompt: 'work', status: 'queued', threadId: 'queued-thread', runLocation: 'container' }],
    };
    const states = new AgentStateService(new QueueProjectionStore(queued), { jobs: new Map() }, () => 10_000);
    const queue = { queuedAgentTasks: async() => [
      { jobId: 'earlier', taskIndex: 0, createdAt: 500 },
      { jobId: 'queued', taskIndex: 0, createdAt: 1_000 },
    ] };
    const projector = new AgentStateProjector(states, new EmptyQueueTelemetry(), () => 10_000,
      {}, undefined, undefined, 0, undefined, queue);

    expect((await projector.snapshot()).rows[0]).toMatchObject({ state: 'queued', queuePosition: 2 });
  });
});
