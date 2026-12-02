// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../tools/agents/jobRegistry';

interface AgentLineageReadStore {
  lineageForParentThread?(parentThreadId: string, limit?: number, includeReports?: boolean): Promise<AgentJob[]>;
  jobsForList(limit: number, includeFinished: boolean, includeReports?: boolean): Promise<AgentJob[]>;
}

/** Instance-owned lineage read cache and single-flight query coordinator. */
export class AgentLineageReadCache {
  private readonly reads = new Map<string, { expiresAt: number; storedAt: number; writeVersion: number; jobs: AgentJob[] }>();
  private readonly inFlight = new Map<string, Promise<AgentJob[]>>();

  constructor(private readonly store: AgentLineageReadStore, private readonly clock: () => number,
    private readonly currentWriteVersion: () => number, private readonly deriveStatus: (job: AgentJob) => AgentJob,
    private readonly onRead: (jobs: AgentJob[]) => void) {}

  async descendants(parentThreadId: string, options?: { maxStaleMs?: number; includeReports?: boolean }): Promise<AgentJob[]> {
    const includeReports = options?.includeReports === true;
    if (this.store.lineageForParentThread) {
      const cacheKey = `${ parentThreadId }:${ includeReports }`;
      const cached = this.reads.get(cacheKey);
      if (cached && options?.maxStaleMs && this.clock() - cached.storedAt <= options.maxStaleMs) return cached.jobs;
      if (cached && cached.expiresAt > this.clock() && cached.writeVersion === this.currentWriteVersion()) return cached.jobs;
      const running = this.inFlight.get(cacheKey);
      if (running) return running;
      const read = this.readLineage(parentThreadId, includeReports).finally(() => {
        if (this.inFlight.get(cacheKey) === read) this.inFlight.delete(cacheKey);
      });
      this.inFlight.set(cacheKey, read);
      return read;
    }
    const jobs = await this.store.jobsForList(100, true, includeReports);
    const threadIds = new Set([parentThreadId]);
    const descendants: AgentJob[] = [];
    let added = true;
    while (added) {
      added = false;
      for (const job of jobs) {
        if (descendants.includes(job) || !job.parentThreadId || !threadIds.has(job.parentThreadId)) continue;
        descendants.push(job);
        for (const task of job.tasks) if (task.threadId) threadIds.add(task.threadId);
        added = true;
      }
    }
    return descendants.sort((a, b) => a.createdAt - b.createdAt);
  }

  private async readLineage(parentThreadId: string, includeReports: boolean): Promise<AgentJob[]> {
    const startedAt = this.currentWriteVersion();
    const cacheKey = `${ parentThreadId }:${ includeReports }`;
    const persisted = await this.store.lineageForParentThread!(parentThreadId, 100, includeReports);
    const jobs = persisted.map(job => this.deriveStatus(job)).filter(job => !job.dismissedAt);
    if (this.reads.size >= 128 && !this.reads.has(cacheKey)) this.reads.delete(this.reads.keys().next().value!);
    this.reads.set(cacheKey, { expiresAt: this.clock() + 6_000, storedAt: this.clock(), writeVersion: startedAt, jobs });
    this.onRead(jobs);
    return jobs;
  }
}
