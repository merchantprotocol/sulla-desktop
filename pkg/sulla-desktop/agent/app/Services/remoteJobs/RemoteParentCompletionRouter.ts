// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobResult } from '../../../tools/agents/jobRegistry';
import type { RemoteCompletionForwarder } from './RemoteCompletionForwarder';

/** One classifier in front of live, accepted-return, and restart-recovery completion paths. */
export class RemoteParentCompletionRouter {
  constructor(private readonly forwarder: RemoteCompletionForwarder) {}

  async deliver(job: AgentJob, results: AgentJobResult[], taskIndex = 0, failureReason?: string): Promise<boolean | undefined> {
    if (job.parentChannel !== 'remote') return undefined;
    const indexes = taskIndex < 0 ? job.tasks.map((_task, index) => index) : [taskIndex];
    let allPersisted = true;
    for (const index of indexes) {
      const result = results[index] ?? job.tasks[index]?.acceptedResult ?? job.tasks[index]?.completion ?? job.results[index];
      const persisted = await this.forwarder.forward(job, index, result, failureReason);
      if (persisted !== true) allPersisted = false;
    }
    return allPersisted;
  }

  async deliverAccepted(job: AgentJob, taskIndex: number): Promise<boolean | undefined> {
    if (job.parentChannel !== 'remote') return undefined;
    const task = job.tasks[taskIndex];
    if (!task || task.returnedAt === undefined) return false;
    return this.forwarder.forward(job, taskIndex, task.acceptedResult ?? task.completion, undefined);
  }

  /** Recovery uses this same route before considering the local completion inbox. */
  async deliverPending(job: AgentJob, taskIndex: number, result: AgentJobResult): Promise<boolean | undefined> {
    if (job.parentChannel !== 'remote') return undefined;
    return this.forwarder.forward(job, taskIndex, result);
  }
}
