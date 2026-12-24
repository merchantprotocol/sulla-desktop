// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { JobLivenessProbe } from './SharedWorkspaceTypes';

/** The slice of an `AgentJob` (agent/tools/agents/jobRegistry) liveness reads. */
export interface LivenessJobRecord {
  tasks: readonly ({ status?: string | null } | null | undefined)[];
}

/** `jobRegistry.getJob` or a test fake. */
export type LivenessJobLookup = (jobId: string) => Promise<LivenessJobRecord | null | undefined>;

/**
 * Answers "is this writer-lease holder still alive?" from the agent job
 * registry (S2 plan §3). A holder is `<jobId>#<taskIndex>`; a bare job id
 * means the whole job (alive while any task is alive).
 *
 * - Alive: task status `queued`, `running`, `parked` or `lost` (a lost task
 *   is still recoverable).
 * - Dead: `completed`, `blocked`, `error`, `stopped`, an unknown status, or
 *   the job or task is missing.
 * - The lookup throws: alive. A second writer then waits rather than
 *   stealing a branch from a job that may still be running.
 */
export class JobRegistryLiveness implements JobLivenessProbe {
  static readonly ALIVE_STATUSES: readonly string[] = Object.freeze(['queued', 'running', 'parked', 'lost']);

  constructor(private readonly getJob: LivenessJobLookup) {}

  async isJobAlive(holderId: string): Promise<boolean> {
    const holder = this.parse(holderId);
    if (!holder) return false;
    let job: LivenessJobRecord | null | undefined;
    try {
      job = await this.getJob(holder.jobId);
    } catch {
      return true;
    }
    const tasks = job && Array.isArray(job.tasks) ? job.tasks : [];
    if (holder.taskIndex === undefined) return tasks.some(task => this.isAlive(task?.status));
    return this.isAlive(tasks[holder.taskIndex]?.status);
  }

  private isAlive(status: string | null | undefined): boolean {
    return typeof status === 'string' && JobRegistryLiveness.ALIVE_STATUSES.includes(status);
  }

  private parse(holderId: string): { jobId: string; taskIndex?: number } | null {
    if (typeof holderId !== 'string') return null;
    const hash = holderId.lastIndexOf('#');
    if (hash < 0) return holderId.trim() ? { jobId: holderId.trim() } : null;
    const jobId = holderId.slice(0, hash).trim();
    const index = holderId.slice(hash + 1);
    if (!jobId || !/^\d{1,6}$/.test(index)) return null;
    return { jobId, taskIndex: Number(index) };
  }
}
