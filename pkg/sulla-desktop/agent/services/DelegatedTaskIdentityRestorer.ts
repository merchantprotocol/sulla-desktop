// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentJobTaskStatusPolicy } from './AgentJobTaskStatusPolicy';
import type { AgentJob } from '../tools/agents/jobRegistry';

export interface DelegatedTaskJobReader {
  findByTaskThread(threadId: string): Promise<AgentJob | undefined>;
}

/** Restores only the durable identity for an exact delegated task thread. */
export class DelegatedTaskIdentityRestorer {
  constructor(
    private readonly jobs: DelegatedTaskJobReader,
    private readonly taskStatusPolicy = new AgentJobTaskStatusPolicy(),
  ) {}

  async restoreForThread(state: any, threadId: string): Promise<boolean> {
    const job = threadId ? await this.jobs.findByTaskThread(threadId) : undefined;
    const taskIndex = job?.tasks.findIndex(task => task.threadId === threadId) ?? -1;
    const task = job?.tasks[taskIndex];
    if (!job || taskIndex < 0 || !task || !this.taskStatusPolicy.isOpen(task.status)) return false;

    this.restore(state, job, taskIndex);
    return true;
  }

  restore(state: any, job: AgentJob, taskIndex: number): void {
    const task = job.tasks[taskIndex];
    const metadata = state?.metadata;
    if (!task || !metadata || typeof metadata !== 'object') return;

    const parentAgentId = this.nonEmpty(job.parentAgentId);
    const managerAgentId = parentAgentId ?? this.nonEmpty(job.parentChannel);
    const parentThreadId = this.nonEmpty(job.parentThreadId);

    metadata.isSubAgent = true;
    metadata.delegatedJobId = job.jobId;
    metadata.delegatedTaskIndex = taskIndex;
    this.assignOrClear(metadata, 'managerAgentId', managerAgentId);
    this.assignOrClear(metadata, 'managerThreadId', parentThreadId);

    if (Object.prototype.hasOwnProperty.call(metadata, 'parentAgentId')) {
      this.assignOrClear(metadata, 'parentAgentId', parentAgentId);
    }
    if (Object.prototype.hasOwnProperty.call(metadata, 'parentThreadId')) {
      this.assignOrClear(metadata, 'parentThreadId', parentThreadId);
    }
  }

  private nonEmpty(value: unknown): string | undefined {
    const normalized = String(value ?? '').trim();
    return normalized || undefined;
  }

  private assignOrClear(metadata: Record<string, unknown>, key: string, value: string | undefined): void {
    if (value) metadata[key] = value;
    else delete metadata[key];
  }
}
