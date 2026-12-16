// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';

/** Port: counts open work anywhere below a delegated thread, not only its direct children. */
export interface DescendantCounter {
  openDescendantsForThread(threadId: string): Promise<number>;
}

/**
 * Counts open tasks in every live job below a thread: queued and running
 * tasks, plus parked tasks that hold their own timed wait (they resume on
 * their own). A parked descendant with no timer of its own is waiting on a
 * decision, a message or this very thread, so counting it would keep the
 * manager re-parking for work that can never settle without it; its own
 * children are still counted at the next depth.
 * A manager whose direct children all finished can still have grandchildren
 * running (a direct child parked, then returned while its own workers run),
 * so "no open direct children" must never be read as "nothing will wake me".
 * Walks the bounded live-job set in memory; depth-guarded against cycles.
 */
export class DelegatedDescendantCounter implements DescendantCounter {
  private static readonly MAX_DEPTH = 8;
  private static readonly OPEN_TASK = new Set(['queued', 'running']);
  private static readonly OPEN_JOB = new Set(['running', 'parked']);

  constructor(private readonly liveJobs: () => Promise<AgentJob[]>, private readonly now: () => number = () => Date.now()) {}

  async openDescendantsForThread(threadId: string): Promise<number> {
    if (!threadId) return 0;
    const jobs = (await this.liveJobs()).filter(job => DelegatedDescendantCounter.OPEN_JOB.has(String(job.status)));
    const visited = new Set<string>([threadId]);
    let frontier = [threadId];
    let open = 0;
    for (let depth = 0; depth < DelegatedDescendantCounter.MAX_DEPTH && frontier.length; depth++) {
      const parents = new Set(frontier);
      frontier = [];
      for (const job of jobs) {
        if (!job.parentThreadId || !parents.has(job.parentThreadId)) continue;
        for (const task of job.tasks ?? []) {
          if (this.settlesOnItsOwn(task)) open += 1;
          if (task?.threadId && !visited.has(task.threadId)) {
            visited.add(task.threadId);
            frontier.push(task.threadId);
          }
        }
      }
    }
    return open;
  }

  private settlesOnItsOwn(task: { status?: unknown; wakeAt?: unknown } | undefined): boolean {
    if (DelegatedDescendantCounter.OPEN_TASK.has(String(task?.status))) return true;
    return task?.status === 'parked' && typeof task.wakeAt === 'number' && task.wakeAt > this.now();
  }
}
