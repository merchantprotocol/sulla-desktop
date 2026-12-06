// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../../tools/agents/jobRegistry';

export interface AgentLineage {
  parentJobId: string | null;
  parentTaskIndex: number | null;
  rootThreadId: string | null;
  depth: number;
  valid: boolean;
}

interface TaskOwner { job: AgentJob; taskIndex: number; threadId: string | null }
interface ParentResolution { owner: TaskOwner | null; valid: boolean }

/** Resolves persisted parent pairs without allowing invalid rows to fall back to thread guesses. */
export class AgentLineageIndex {
  private static readonly MAX_DEPTH = 64;
  private readonly taskByKey = new Map<string, TaskOwner>();
  private readonly taskByThreadId = new Map<string, TaskOwner[]>();
  private readonly lineageByJobId = new Map<string, AgentLineage>();

  constructor(private readonly jobs: AgentJob[]) {
    for (const job of jobs) job.tasks.forEach((task, taskIndex) => {
      // Older interrupted jobs can retain a null JSON array slot. Keep its index stable.
      if (!task) return;
      const owner = { job, taskIndex, threadId: task.threadId ?? null };
      this.taskByKey.set(this.key(job.jobId, taskIndex), owner);
      if (task.threadId) {
        const owners = this.taskByThreadId.get(task.threadId) ?? [];
        owners.push(owner);
        this.taskByThreadId.set(task.threadId, owners);
      }
    });
  }

  lineage(job: AgentJob): AgentLineage {
    const cached = this.lineageByJobId.get(job.jobId);
    if (cached) return cached;

    const visited = new Set<string>([job.jobId]);
    let current = job;
    let currentParent = this.resolveParent(current);
    let depth = 0;
    if (!currentParent.valid) return this.remember(job.jobId, this.invalidLineage());

    while (currentParent.owner) {
      if (depth >= AgentLineageIndex.MAX_DEPTH) return this.remember(job.jobId, this.invalidLineage());
      if (visited.has(currentParent.owner.job.jobId)) return this.remember(job.jobId, this.invalidLineage());
      visited.add(currentParent.owner.job.jobId);
      current = currentParent.owner.job;
      depth += 1;
      currentParent = this.resolveParent(current);
      if (!currentParent.valid) return this.remember(job.jobId, this.invalidLineage());
    }

    const immediate = this.resolveParent(job).owner;
    return this.remember(job.jobId, {
      parentJobId: immediate?.job.jobId ?? null,
      parentTaskIndex: immediate?.taskIndex ?? null,
      rootThreadId: current.parentThreadId ?? null,
      depth,
      valid: true,
    });
  }

  descendants(parentThreadId: string): AgentJob[] {
    const owners = this.taskByThreadId.get(parentThreadId) ?? [];
    if (owners.length > 1) return [];
    if (owners.length === 1) {
      const [owner] = owners;
      if (!this.lineage(owner.job).valid) return [];
      return this.jobs.filter(job => this.descendsFromTask(job, owner))
        .sort((left, right) => left.createdAt - right.createdAt || left.jobId.localeCompare(right.jobId));
    }
    return this.jobs.filter(job => {
      const lineage = this.lineage(job);
      return lineage.valid && lineage.rootThreadId === parentThreadId;
    }).sort((left, right) => left.createdAt - right.createdAt || left.jobId.localeCompare(right.jobId));
  }

  private descendsFromTask(job: AgentJob, owner: TaskOwner): boolean {
    if (job.jobId === owner.job.jobId || !this.lineage(job).valid) return false;
    const visited = new Set<string>([job.jobId]);
    let current = job;
    for (let depth = 0; depth < AgentLineageIndex.MAX_DEPTH; depth += 1) {
      const parent = this.resolveParent(current);
      if (!parent.valid) return false;
      if (!parent.owner) return false;
      if (parent.owner.job.jobId === owner.job.jobId && parent.owner.taskIndex === owner.taskIndex) return true;
      if (visited.has(parent.owner.job.jobId)) return false;
      visited.add(parent.owner.job.jobId);
      current = parent.owner.job;
    }
    return false;
  }

  private resolveParent(job: AgentJob): ParentResolution {
    const state = job.parentIdentityState;
    const hasJob = job.parentJobId !== undefined && job.parentJobId !== null;
    const hasIndex = job.parentTaskIndex !== undefined && job.parentTaskIndex !== null;
    const identityThreadId = job.parentIdentityThreadId ?? job.parentThreadId ?? null;

    if (state === 'invalid') return { owner: null, valid: false };
    if (state === 'unbound') return { owner: null, valid: !hasJob && !hasIndex && !job.parentIdentityThreadId };

    if (state === 'validated' || state === 'legacy_inferred' || hasJob || hasIndex) {
      if (!hasJob || !hasIndex || !identityThreadId || job.parentThreadId !== identityThreadId
        || (state !== undefined && !job.parentIdentityThreadId)) return { owner: null, valid: false };
      const owner = this.taskByKey.get(this.key(job.parentJobId!, job.parentTaskIndex!));
      if (!owner || owner.job.jobId === job.jobId || owner.threadId !== identityThreadId) return { owner: null, valid: false };
      if (state !== 'validated') {
        const owners = this.taskByThreadId.get(identityThreadId) ?? [];
        if (owners.length !== 1 || owners[0].job.jobId !== owner.job.jobId || owners[0].taskIndex !== owner.taskIndex) {
          return { owner: null, valid: false };
        }
      }
      return { owner, valid: true };
    }

    // Only an unbound legacy row may infer, and exactly one task must own its thread.
    if (state === 'legacy_unbound' || state === undefined) {
      if (hasJob || hasIndex || job.parentIdentityThreadId) return { owner: null, valid: false };
      const threadId = job.parentThreadId;
      if (!threadId) return { owner: null, valid: true };
      const owners = this.taskByThreadId.get(threadId) ?? [];
      if (owners.length === 0) return { owner: null, valid: true };
      return owners.length === 1 ? { owner: owners[0], valid: true } : { owner: null, valid: false };
    }
    return { owner: null, valid: false };
  }

  private key(jobId: string, taskIndex: number): string { return `${ jobId }:${ taskIndex }`; }
  private invalidLineage(): AgentLineage { return { parentJobId: null, parentTaskIndex: null, rootThreadId: null, depth: 0, valid: false } }
  private remember(jobId: string, lineage: AgentLineage): AgentLineage { this.lineageByJobId.set(jobId, lineage); return lineage }
}
