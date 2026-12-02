// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../tools/agents/jobRegistry';

interface AgentStateReadStore {
  jobsForList(limit: number, includeFinished: boolean, includeReports?: boolean): Promise<AgentJob[]>;
  jobsForProjection?(recentMs: number, options?: { liveChildren?: boolean }): Promise<AgentJob[]>;
  jobsForRoster?(): Promise<AgentJob[]>;
}

/** Instance-owned, write-versioned snapshots for bounded presentation reads. */
export class AgentStateReadSnapshots {
  private readonly listSnapshots = new Map<string, { writeVersion: number; jobs: AgentJob[] }>();
  private readonly projectionSnapshots = new Map<string, { writeVersion: number; expiresAt: number; jobs: AgentJob[] }>();
  private rosterSnapshot?: { writeVersion: number; jobs: AgentJob[] };

  constructor(private readonly store: AgentStateReadStore, private readonly clock: () => number,
    private readonly currentWriteVersion: () => number, private readonly deriveStatus: (job: AgentJob) => AgentJob) {}

  async jobsForProjection(recentMs: number, options: { liveChildren?: boolean } = {}): Promise<AgentJob[]> {
    const boundedRecentMs = Math.max(0, Math.trunc(recentMs) || 0);
    const liveChildren = options.liveChildren === true;
    const key = `${ boundedRecentMs }:${ liveChildren }`;
    const now = this.clock();
    const version = this.currentWriteVersion();
    const cached = this.projectionSnapshots.get(key);
    if (cached?.writeVersion === version && now < cached.expiresAt) return this.clone(cached.jobs);
    const rows = this.store.jobsForProjection
      ? await this.store.jobsForProjection(boundedRecentMs, { liveChildren })
      : await this.store.jobsForList(100, true);
    const jobs = rows.map(job => this.deriveStatus(job));
    const expiresAt = jobs.filter(job => !['running', 'parked'].includes(job.status))
      .reduce((expiry, job) => Math.min(expiry, (job.finishedAt ?? job.createdAt) + boundedRecentMs), Number.POSITIVE_INFINITY);
    if (this.currentWriteVersion() === version) this.rememberProjection(key, jobs, expiresAt, version);
    return this.clone(jobs);
  }

  async jobsForRoster(): Promise<AgentJob[]> {
    if (this.rosterSnapshot?.writeVersion === this.currentWriteVersion()) return this.clone(this.rosterSnapshot.jobs);
    const version = this.currentWriteVersion();
    if (!this.store.jobsForRoster) throw new Error('Compact live roster read is unavailable');
    const jobs = (await this.store.jobsForRoster()).map(job => this.deriveStatus(job));
    if (this.currentWriteVersion() === version) this.rosterSnapshot = { writeVersion: version, jobs: this.clone(jobs) };
    return this.clone(jobs);
  }

  async list(limit = 25, includeFinished = true, includeReports = false): Promise<AgentJob[]> {
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25));
    const key = `${ safeLimit }:${ includeFinished }:${ includeReports }`;
    const version = this.currentWriteVersion();
    const cached = this.listSnapshots.get(key);
    if (cached?.writeVersion === version) return this.clone(cached.jobs);
    const rows = await this.store.jobsForList(safeLimit, includeFinished, includeReports);
    const visible = rows.map(job => this.deriveStatus(job)).filter(job => !job.dismissedAt).sort((a, b) => b.createdAt - a.createdAt);
    const active = visible.filter(job => ['running', 'parked'].includes(job.status));
    const terminal = includeFinished ? visible.filter(job => !['running', 'parked'].includes(job.status)).slice(0, safeLimit) : [];
    const snapshot = [...active, ...terminal].sort((a, b) => b.createdAt - a.createdAt);
    if (this.currentWriteVersion() === version) this.rememberList(key, snapshot, version);
    return this.clone(snapshot);
  }

  private clone(jobs: AgentJob[]): AgentJob[] { return jobs.map(job => structuredClone(job)); }

  private rememberList(key: string, jobs: AgentJob[], version: number): void {
    if (this.listSnapshots.size >= 64 && !this.listSnapshots.has(key)) this.listSnapshots.delete(this.listSnapshots.keys().next().value!);
    this.listSnapshots.set(key, { writeVersion: version, jobs: this.clone(jobs) });
  }

  private rememberProjection(key: string, jobs: AgentJob[], expiresAt: number, version: number): void {
    if (this.projectionSnapshots.size >= 16 && !this.projectionSnapshots.has(key)) this.projectionSnapshots.delete(this.projectionSnapshots.keys().next().value!);
    this.projectionSnapshots.set(key, { writeVersion: version, expiresAt, jobs: this.clone(jobs) });
  }
}
