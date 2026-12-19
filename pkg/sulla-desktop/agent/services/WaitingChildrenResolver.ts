// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';

/** Counts direct open child tasks for a parked or waiting agent thread. */
export interface OpenChildrenCounter {
  openChildrenForThread(threadId: string): Promise<number>;
}

/**
 * Resolves a delegated task's direct open child count for `agent_jobs.waiting_on_children`.
 * Uses `openChildrenForThread` (consistent with `AgentJobLifecycleService.parkWhenWaiting`)
 * and fails soft to `0` so transient lookup errors never abort a park or re-park path.
 */
export class WaitingChildrenResolver {
  constructor(
    private readonly loadJob: (jobId: string) => Promise<Pick<AgentJob, 'tasks'> | undefined>,
    private readonly children: OpenChildrenCounter,
    private readonly warn: (message: string, error: unknown) => void = (message, error) => console.warn(message, error),
  ) {}

  async countForTask(jobId: string, taskIndex: number): Promise<number> {
    try {
      const job = await this.loadJob(jobId);
      const threadId = job?.tasks?.[taskIndex]?.threadId;
      if (!threadId) return 0;
      const count = await this.children.openChildrenForThread(threadId);
      return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
    } catch (error) {
      this.warn(`[WaitingChildrenResolver] Failed to resolve waitingOnChildren for ${ jobId }#${ taskIndex }; falling back to 0:`, error);
      return 0;
    }
  }
}
