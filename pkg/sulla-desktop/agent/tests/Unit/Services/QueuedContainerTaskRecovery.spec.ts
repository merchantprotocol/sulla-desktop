// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import { AgentTaskQueueOrder, type QueuedAgentTaskIdentity } from '../../../app/ValueObjects/AgentTaskQueueOrder';
import { AgentJobDispatchClaims, type AgentJobDispatchState } from '../../../app/Services/AgentJobDispatchClaims';
import { QueuedContainerTaskRecovery, type QueuedContainerTaskJobReader, type QueuedContainerTaskPageSource } from '../../../app/Services/QueuedContainerTaskRecovery';

class MemoryJobState implements AgentJobDispatchState {
  readonly jobs = new Map<string, AgentJob>();

  async mutateJob(jobId: string, mutate: (current: AgentJob) => AgentJob | undefined): Promise<AgentJob | undefined> {
    const current = this.jobs.get(jobId);
    if (!current) return undefined;
    const next = mutate(structuredClone(current));
    if (!next) return undefined;
    this.jobs.set(jobId, structuredClone(next));
    return next;
  }
}

class MemoryQueuedTaskPageSource implements QueuedContainerTaskPageSource {
  readonly pages: Array<{ after?: QueuedAgentTaskIdentity; limit: number }> = [];
  private readonly order = new AgentTaskQueueOrder();
  private readonly rows: QueuedAgentTaskIdentity[];

  constructor(state: MemoryJobState) {
    const tasks: QueuedAgentTaskIdentity[] = [];
    for (const job of state.jobs.values()) {
      if (!['running', 'parked'].includes(job.status) || job.visibility === 'tab') continue;
      for (let taskIndex = 0; taskIndex < job.tasks.length; taskIndex++) {
        const task = job.tasks[taskIndex];
        if (task.status !== 'queued' || task.startedAt != null || task.runLocation !== 'container') continue;
        tasks.push({ jobId: job.jobId, taskIndex, createdAt: job.createdAt });
      }
    }
    this.rows = this.order.sort(tasks);
  }

  async queuedNeverStartedContainerTasksPage(after: QueuedAgentTaskIdentity | undefined, limit: number, createdBefore: number): Promise<QueuedAgentTaskIdentity[]> {
    this.pages.push({ after, limit });
    return this.rows
      .filter(task => task.createdAt <= createdBefore)
      .filter(task => !after || this.order.compare(task, after) > 0)
      .slice(0, limit);
  }
}

class MemoryQueuedTaskJobReader implements QueuedContainerTaskJobReader {
  constructor(
    private readonly state: MemoryJobState,
    private readonly claims: AgentJobDispatchClaims,
    private readonly staleJobs = new Map<string, AgentJob>(),
    private readonly claimVisibility: (jobId: string, taskIndex: number) => boolean = (jobId, taskIndex) => claims.isClaimed(jobId, taskIndex),
  ) {}

  async job(jobId: string): Promise<AgentJob | undefined> {
    return structuredClone(this.staleJobs.get(jobId) ?? this.state.jobs.get(jobId));
  }

  isTaskDispatchClaimed(jobId: string, taskIndex: number): boolean {
    return this.claimVisibility(jobId, taskIndex);
  }
}

class QueuedContainerTaskRecoverySpec {
  private readonly order = new AgentTaskQueueOrder();

  async recoversEveryPageInDurableOrder(): Promise<void> {
    const state = new MemoryJobState();
    const claims = new AgentJobDispatchClaims(state);
    const jobIds = ['job-e', 'job-c', 'job-a', 'job-d', 'job-b'];
    for (const jobId of jobIds) {
      state.jobs.set(jobId, {
        jobId,
        status: 'running',
        createdAt: 100,
        finishedAt: null,
        taskCount: 1,
        results: [],
        visibility: 'hidden',
        completionDeliveredAt: null,
        dismissedAt: null,
        tasks: [{ agentId: 'worker', label: jobId, prompt: 'do work', status: 'queued', runLocation: 'container', threadId: `thread-${ jobId }` }],
      });
    }

    const queue = new MemoryQueuedTaskPageSource(state);
    const jobs = new MemoryQueuedTaskJobReader(state, claims);
    const scheduled: string[] = [];
    const started: string[] = [];
    const claimsInFlight: Array<Promise<void>> = [];
    const recovery = new QueuedContainerTaskRecovery(queue, jobs, (job, taskIndex) => {
      const key = `${ job.jobId }#${ taskIndex }`;
      scheduled.push(key);
      const threadId = job.tasks[taskIndex].threadId!;
      claimsInFlight.push(claims.claimQueued(job.jobId, taskIndex, threadId).then(claimed => {
        if (claimed) started.push(key);
      }));
    });

    await recovery.run(200, 2);
    await Promise.all(claimsInFlight);

    const expected = this.order.sort(jobIds.map(jobId => ({ jobId, taskIndex: 0, createdAt: 100 }))).map(task => `${ task.jobId }#${ task.taskIndex }`);
    expect(queue.pages).toHaveLength(3);
    expect(scheduled).toEqual(expected);
    expect(started).toEqual(expected);
    expect(new Set(started).size).toBe(5);
  }

  async skipsAQueuedRowAlreadyClaimedByFreshDispatch(): Promise<void> {
    const state = new MemoryJobState();
    const job: AgentJob = {
      jobId: 'fresh-wins',
      status: 'running',
      createdAt: 100,
      finishedAt: null,
      taskCount: 1,
      results: [],
      visibility: 'hidden',
      completionDeliveredAt: null,
      dismissedAt: null,
      tasks: [{ agentId: 'worker', label: 'fresh', prompt: 'do work', status: 'queued', runLocation: 'container', threadId: 'fresh-thread' }],
    };
    state.jobs.set(job.jobId, job);
    const claims = new AgentJobDispatchClaims(state);
    const queue = new MemoryQueuedTaskPageSource(state);
    // Capture the durable page before a fresh dispatcher wins the claim, modeling the
    // page-read/CAS race without relying on a live query to return an already-running row.
    const stalePageJob = structuredClone(job);
    const freshClaim = await claims.claimQueued(job.jobId, 0, 'fresh-thread');
    expect(freshClaim).toBeDefined();
    const jobs = new MemoryQueuedTaskJobReader(state, claims, new Map([[job.jobId, stalePageJob]]), () => false);
    const starts: string[] = [];
    const recoveryClaims: Array<Promise<void>> = [];
    const recovery = new QueuedContainerTaskRecovery(queue, jobs, (candidate, taskIndex) => {
      recoveryClaims.push(claims.claimRecoverable(candidate.jobId, taskIndex, 'fresh-thread').then(claimed => {
        if (claimed) starts.push(candidate.jobId);
      }));
    });

    await recovery.run(200, 1);
    await Promise.all(recoveryClaims);

    expect(recoveryClaims).toHaveLength(1);
    expect(starts).toEqual([]);
    expect(claims.isClaimed(job.jobId, 0)).toBe(true);
  }
}

describe('QueuedContainerTaskRecovery', () => {
  const spec = new QueuedContainerTaskRecoverySpec();

  it('recovers more than one page once each in durable order', async() => {
    // risk: startup recovery strands work after an in-memory limit or replays rows while paging.
    await spec.recoversEveryPageInDurableOrder();
  }, 3_000);

  it('does not start a queued task already claimed by a fresh dispatch', async() => {
    // risk: fresh startup dispatch racing recovery starts the same agent twice.
    await spec.skipsAQueuedRowAlreadyClaimedByFreshDispatch();
  }, 3_000);
});
