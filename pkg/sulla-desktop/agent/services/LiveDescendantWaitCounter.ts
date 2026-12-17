// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentLineageIndex } from '../app/Services/AgentLineageIndex';
import { DescendantWaitCounter } from '../app/Services/DescendantWaitCounter';

import type { AgentJob } from '../tools/agents/jobRegistry';

/** Counts authoritative live descendant tasks for a parked or waiting agent thread. */
export interface WaitingChildrenCounter {
  countForThread(threadId: string): Promise<number>;
}

/**
 * Computes a thread's live descendant count using the same lineage index and task liveness
 * rules as the fleet projection, excluding jobs with a pending terminal write.
 */
export class LiveDescendantWaitCounter implements WaitingChildrenCounter {
  constructor(
    private readonly liveJobs: () => Promise<AgentJob[]>,
    private readonly isPendingTerminal: (jobId: string) => boolean = () => false,
  ) {}

  async countForThread(threadId: string): Promise<number> {
    if (!threadId) return 0;
    const jobs = (await this.liveJobs()).filter(job => !this.isPendingTerminal(job.jobId));
    return new DescendantWaitCounter(new AgentLineageIndex(jobs)).runningDescendantsOf({ threadId });
  }
}
