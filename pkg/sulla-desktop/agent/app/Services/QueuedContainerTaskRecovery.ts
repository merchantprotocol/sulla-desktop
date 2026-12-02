// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentTaskQueueOrder, type QueuedAgentTaskIdentity } from '../ValueObjects/AgentTaskQueueOrder';
import type { AgentJob } from '../../tools/agents/jobRegistry';

export interface QueuedContainerTaskPageSource {
  queuedNeverStartedContainerTasksPage(
    after: QueuedAgentTaskIdentity | undefined,
    limit: number,
    createdBefore: number,
  ): Promise<QueuedAgentTaskIdentity[]>;
}

export interface QueuedContainerTaskJobReader {
  job(jobId: string): Promise<AgentJob | undefined>;
  isTaskDispatchClaimed(jobId: string, taskIndex: number): boolean;
}

/** Rehydrates every durable never-started container task in the same FIFO used by admission and display. */
export class QueuedContainerTaskRecovery {
  constructor(
    private readonly queue: QueuedContainerTaskPageSource,
    private readonly jobs: QueuedContainerTaskJobReader,
    private readonly dispatch: (job: AgentJob, taskIndex: number) => void,
    private readonly onObserved: (identity: QueuedAgentTaskIdentity, job: AgentJob | undefined) => void = () => {},
    private readonly order = new AgentTaskQueueOrder(),
  ) {}

  async run(createdBefore: number, pageSize = 128, signal?: AbortSignal): Promise<number> {
    const limit = Number.isFinite(pageSize) ? Math.max(1, Math.floor(pageSize)) : 128;
    let cursor: QueuedAgentTaskIdentity | undefined;
    let scheduled = 0;
    while (!signal?.aborted) {
      const page = this.order.sort(await this.queue.queuedNeverStartedContainerTasksPage(cursor, limit, createdBefore));
      if (page.length === 0) return scheduled;
      for (const identity of page) {
        cursor = identity;
        if (signal?.aborted) return scheduled;
        const job = await this.jobs.job(identity.jobId);
        this.onObserved(identity, job);
        const task = job?.tasks[identity.taskIndex];
        if (!job || !['running', 'parked'].includes(job.status) || job.visibility === 'tab'
            || !task || task.status !== 'queued' || task.startedAt != null || task.returnedAt != null || task.finishedAt != null) continue;
        // A fresh spawn may have claimed this row after the page was read. Check both before scheduling;
        // resumeInterruptedTask also uses the durable dispatch CAS before it can start the turn.
        if (this.jobs.isTaskDispatchClaimed(identity.jobId, identity.taskIndex)) continue;
        this.dispatch(job, identity.taskIndex);
        scheduled++;
      }
      if (page.length < limit) return scheduled;
    }
    return scheduled;
  }
}
