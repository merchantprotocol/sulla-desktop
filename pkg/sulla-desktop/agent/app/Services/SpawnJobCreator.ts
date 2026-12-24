// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Clock } from '@sulla/foundation';
import { AgentJobTaskStatusPolicy } from '../../services/AgentJobTaskStatusPolicy';
import { JobAbortScope } from './JobAbortScope';
import { JobIdGenerator } from './JobIdGenerator';
import { JobRecoveryService } from './JobRecoveryService';
import { JobRuntimeRegistry } from './JobRuntimeRegistry';
import { SpawnDedupeGuard } from './SpawnDedupeGuard';
import type { AgentJob, AgentJobTask, CreateJobOptions } from '../../tools/agents/jobRegistry';

export interface SpawnJobRepository {
  findInlineReview(parentThreadId: string, task: AgentJobTask): Promise<AgentJob | undefined>;
  recentSpawnJob(parentThreadId: string | undefined, parentAgentId: string | undefined, label: string, since: number): Promise<AgentJob | undefined>;
}

export interface SpawnJobStateWriter {
  create(job: AgentJob): Promise<unknown>;
}

export interface SpawnParentTaskLocator {
  findTaskByThread(threadId: string): Promise<{ job: AgentJob; taskIndex: number } | undefined>;
}

/** Creates durable jobs and serializes labeled spawn retries. */
export class SpawnJobCreator {
  constructor(
    private readonly repository: SpawnJobRepository,
    private readonly runtime: JobRuntimeRegistry,
    private readonly recovery: JobRecoveryService,
    private readonly clock: Clock,
    private readonly ids: JobIdGenerator,
    private readonly dedupe: SpawnDedupeGuard,
    private readonly states: SpawnJobStateWriter,
    private readonly taskLocator?: SpawnParentTaskLocator,
    private readonly taskStatusPolicy = new AgentJobTaskStatusPolicy(),
  ) {}

  async create(taskInput: number | AgentJobTask[], parentChannel?: string, parentThreadId?: string, options: CreateJobOptions = {}): Promise<AgentJob> {
    await this.recovery.ensureHydrated();
    const tasks = Array.isArray(taskInput) ? taskInput : [];
    const task = tasks.length === 1 ? tasks[0] : undefined;
    if (parentThreadId && task?.inlineReviewDigest && task.followUpOf) {
      const ref = task.followUpOf;
      const key = JSON.stringify(['inline-review', parentThreadId, ref.jobId, ref.taskIndex,
        task.inlineReviewDigest, task.agentId, task.workerModelRoute?.agentId, task.workerModelRoute?.revision,
        task.workerModelRoute?.editToken ?? '']);
      const result = await this.dedupe.run(key, () => this.repository.findInlineReview(parentThreadId, task),
        () => this.insert(tasks, parentChannel, parentThreadId, options));
      return result.deduplicated ? { ...result.value, deduplicated: true } : result.value;
    }
    const label = options.dedupeLabel?.trim();
    const key = label && tasks.length === 1 ? `${ parentThreadId ? `thread:${ parentThreadId }` : `agent:${ options.parentAgentId ?? parentChannel ?? '' }` }\0${ label }` : undefined;
    const result = await this.dedupe.run(key, () => this.find(parentThreadId, options.parentAgentId, label), () => this.insert(tasks, parentChannel, parentThreadId, options));
    if (result.deduplicated) result.value.deduplicated = true;
    return result.value;
  }

  private async find(parentThreadId: string | undefined, parentAgentId: string | undefined, label: string | undefined): Promise<AgentJob | undefined> {
    if (!label) return undefined;
    const since = this.clock.now().getTime() - SpawnDedupeGuard.WINDOW_MS;
    const cached = Array.from(this.runtime.jobs.values()).find(job => job.tasks.length === 1 && job.parentThreadId === parentThreadId && (parentThreadId || job.parentAgentId === parentAgentId) && job.tasks[0].label === label && this.dedupe.isEligible(job));
    if (cached) return cached;
    const persisted = await this.repository.recentSpawnJob(parentThreadId, parentAgentId, label, since);
    return persisted && this.dedupe.isEligible(persisted) ? persisted : undefined;
  }

  private async insert(tasks: AgentJobTask[], parentChannel: string | undefined, parentThreadId: string | undefined, options: CreateJobOptions): Promise<AgentJob> {
    const parentJobDetached = await this.shouldDetachFromCompletedOwner(parentThreadId);
    const job: AgentJob = {
      jobId: this.ids.next(), status: 'running', createdAt: this.clock.now().getTime(), finishedAt: null,
      taskCount: tasks.length, results: [], tasks, parentChannel, parentThreadId, parentAgentId: options.parentAgentId,
      ...(parentJobDetached ? { parentJobDetached: true, parentJobId: null, parentTaskIndex: null } : {}),
      visibility: options.visibility ?? 'hidden', completionDeliveredAt: null, dismissedAt: null,
    };
    await this.states.create(job);
    this.runtime.abortScopes.set(job.jobId, new JobAbortScope());
    void import('../../extensions/HookRegistry').then(({ extensionHooks }) => extensionHooks.runAction('on_agent_job_start', { jobId: job.jobId, taskCount: tasks.length, parentAgentId: options.parentAgentId }));
    return job;
  }

  private async shouldDetachFromCompletedOwner(parentThreadId: string | undefined): Promise<boolean> {
    if (!parentThreadId || !this.taskLocator) return false;
    const owner = await this.taskLocator.findTaskByThread(parentThreadId);
    const ownerTask = owner?.job.tasks[owner.taskIndex];
    if (!owner || !ownerTask) return false;
    return this.taskStatusPolicy.isCompletedDelegatedOwner(owner.job.status, ownerTask.status);
  }
}
