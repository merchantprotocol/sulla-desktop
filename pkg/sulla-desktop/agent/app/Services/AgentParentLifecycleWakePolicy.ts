// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../tools/agents/jobRegistry';

interface ParentTaskLookup { findByTaskThread(threadId: string): Promise<AgentJob | undefined> }
interface PendingDecisionLookup { hasPendingDecision(threadId: string): Promise<boolean> }

/** Keeps explicit parent pauses/stops intact while allowing parked managers to resume. */
export class AgentParentLifecycleWakePolicy {
  constructor(private readonly tasks: ParentTaskLookup, private readonly decisions: PendingDecisionLookup) {}

  async canWake(threadId: string): Promise<boolean> {
    try {
      // A lifecycle notice is not a human answer. Never interrupt a durable
      // decision wait, even when this task is otherwise ordinarily wakeable.
      if (await this.decisions.hasPendingDecision(threadId)) return false;
      const job = await this.tasks.findByTaskThread(threadId);
      if (!job) return true; // A top-level chat has no delegated task status to preserve.
      const taskIndex = job.tasks.findIndex(candidate => candidate.threadId === threadId);
      const task = job.tasks[taskIndex];
      if (!task || ['stopped', 'failed', 'completed'].includes(job.status)) return false;
      const status = String(task.status);
      if (['stopped', 'failed', 'error', 'lost', 'completed', 'blocked', 'paused', 'canceled', 'cancelled'].includes(status)) return false;
      // A parked task is not an explicit pause: dispatchToAgent safely rehydrates
      // dormant tasks, while the graph service cancels a timer before that wake.
      if (status === 'parked') return true;
      return status === 'running' || status === 'queued';
    } catch {
      // Fail closed: the notice remains in the durable inbox until a safe retry.
      return false;
    }
  }
}
