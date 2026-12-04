// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../tools/agents/jobRegistry';

interface ParentTaskLookup { findByTaskThread(threadId: string): Promise<AgentJob | undefined> }

/** Keeps explicit parent pauses/stops intact while allowing a runner-owned parked manager to resume. */
export class AgentParentLifecycleWakePolicy {
  constructor(private readonly tasks: ParentTaskLookup, private readonly hasLiveWaiter: (threadId: string) => boolean) {}

  async canWake(threadId: string): Promise<boolean> {
    try {
      const job = await this.tasks.findByTaskThread(threadId);
      if (!job) return true; // A top-level chat has no delegated task status to preserve.
      const task = job.tasks.find(candidate => candidate.threadId === threadId);
      if (!task || ['stopped', 'failed', 'completed'].includes(job.status)) return false;
      const status = String(task.status);
      if (['stopped', 'failed', 'error', 'lost', 'completed', 'blocked', 'paused', 'canceled', 'cancelled'].includes(status)) return false;
      if (status === 'parked') return this.hasLiveWaiter(threadId);
      return status === 'running' || status === 'queued';
    } catch {
      // Fail closed: the notice remains in the durable inbox until a safe retry.
      return false;
    }
  }
}
