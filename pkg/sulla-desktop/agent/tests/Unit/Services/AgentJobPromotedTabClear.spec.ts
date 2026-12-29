// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Closing a promoted hidden task's tab hands its decision cards back to the parent.
 * Real AgentJobService + AgentStateService over an in-memory row store.
 */
import { PostgresConnection } from '@sulla/foundation/postgres';
import { SystemClock } from '@sulla/foundation';
import { describe, expect, it } from 'vitest';

import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { AgentJobService } from '../../../app/Services/AgentJobService';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { JobIdGenerator } from '../../../app/Services/JobIdGenerator';
import { JobRecoveryService } from '../../../app/Services/JobRecoveryService';
import { JobRuntimeRegistry } from '../../../app/Services/JobRuntimeRegistry';
import { JobStopService } from '../../../app/Services/JobStopService';
import { JobTaskLocator } from '../../../app/Services/JobTaskLocator';
import { JobWrapUpService } from '../../../app/Services/JobWrapUpService';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

class InMemoryAgentStateStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { return Array.from(this.durable.values()).map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> { const job = this.durable.get(jobId); return job ? structuredClone(job) : undefined; }
  async jobsForList(): Promise<AgentJob[]> { return this.allJobs(); }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = this.durable.get(jobId); return job ? [structuredClone(job)] : []; }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true; }
}

const job = (jobId: string, visibility: 'hidden' | 'tab'): AgentJob => ({
  jobId, status: 'running', createdAt: 1_000, finishedAt: null, taskCount: 1, results: [], visibility,
  parentChannel: 'sulla-desktop', parentThreadId: 'parent-thread',
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', startedAt: 1_000, threadId: 'tab-thread', promotedToTab: true }],
});

function harness() {
  const store = new InMemoryAgentStateStore([job('job-hidden', 'hidden'), job('job-tab', 'tab')]);
  const repository = new AgentJobRepository(new PostgresConnection({ query: async() => { throw new Error('unexpected Postgres query') } }));
  const runtime = new JobRuntimeRegistry();
  const recovery = new JobRecoveryService(repository);
  const clock = new SystemClock();
  const states = new AgentStateService(store, runtime);
  const locator = new JobTaskLocator(repository, runtime, recovery);
  const stops = new JobStopService(states, runtime, clock, locator);
  const service = new AgentJobService(repository, runtime, recovery, clock, new JobIdGenerator(clock), locator, states, stops, new JobWrapUpService(stops, { send: async() => undefined }));
  return { service, promoted: (jobId: string) => store.durable.get(jobId)!.tasks[0].promotedToTab };
}

describe('AgentJobService.clearPromotedTaskForTab', () => {
  it('clears the promoted marker of a hidden task when its tab closes', async() => {
    // risk: routing — a closed tab must stop capturing the task's decision cards.
    const h = harness();
    await expect(h.service.clearPromotedTaskForTab('job-hidden#0', 'tab-thread')).resolves.toBe(true);
    expect(h.promoted('job-hidden')).toBe(false);
  });

  it.each([
    { name: 'tab-visibility job', contractId: 'job-tab#0', threadId: 'tab-thread', jobId: 'job-tab' },
    { name: 'mismatched thread', contractId: 'job-hidden#0', threadId: 'other-thread', jobId: 'job-hidden' },
    { name: 'missing task', contractId: 'job-hidden#3', threadId: 'tab-thread', jobId: 'job-hidden' },
    { name: 'no # suffix', contractId: 'job-hidden', threadId: 'tab-thread', jobId: 'job-hidden' },
    { name: 'non-numeric suffix', contractId: 'job-hidden#x', threadId: 'tab-thread', jobId: 'job-hidden' },
    { name: 'leading-zero suffix', contractId: 'job-hidden#00', threadId: 'tab-thread', jobId: 'job-hidden' },
  ])('is a no-op for a $name', async({ contractId, threadId, jobId }) => {
    // risk: routing — a stray close must never unpromote a different or real tab task.
    const h = harness();
    await expect(h.service.clearPromotedTaskForTab(contractId, threadId)).resolves.toBe(false);
    expect(h.promoted(jobId)).toBe(true);
  });
});
