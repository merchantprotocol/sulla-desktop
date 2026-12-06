// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobResult, AgentJobTask, AgentJobTaskStatus, OrphanedChildNotice } from '../tools/agents/jobRegistry';

export interface PersistedParentLineage {
  parentChannel: string | null;
  parentThreadId: string | null;
  parentJobId: string | null;
  parentTaskIndex: number | null;
}

export interface OrphanedChildJobStore {
  findPersistedTaskByThread(threadId: string): Promise<{ job: AgentJob; taskIndex: number } | undefined>;
  findPersistedParentLineage(jobId: string): Promise<PersistedParentLineage | undefined>;
  appendOrphanNotice(jobId: string, notice: OrphanedChildNotice): Promise<boolean>;
}

export interface OrphanedTerminalManager {
  job: AgentJob;
  taskIndex: number;
  jobStatus: AgentJob['status'];
  taskStatus: AgentJobTaskStatus;
}

export interface OrphanedChildCapture {
  notice: OrphanedChildNotice;
  manager: AgentJob;
  managerTaskIndex: number;
  terminalManagers?: OrphanedTerminalManager[];
}

export type OrphanedChildResolution =
  | { kind: 'direct' | 'orphaned'; route: { channel: string; threadId: string }; capture?: OrphanedChildCapture }
  | { kind: 'unavailable'; capture?: OrphanedChildCapture };

/** Redirects accepted results through terminal manager tasks using persisted job/task lineage. */
export class OrphanedChildResultService {
  constructor(private readonly jobs: OrphanedChildJobStore, private readonly clock: () => number = Date.now) {}

  async resolve(child: AgentJob, results: AgentJobResult[], taskIndex: number): Promise<OrphanedChildResolution> {
    const persistedChild = await this.withPersistedLineage(child);
    if (!persistedChild?.parentThreadId) return { kind: 'unavailable' };

    let parentOwner = await this.jobs.findPersistedTaskByThread(persistedChild.parentThreadId);
    if (!this.parentMatches(persistedChild, parentOwner)) {
      return parentOwner || !this.isRootParent(persistedChild)
        ? { kind: 'unavailable' }
        : { kind: 'direct', route: this.routeFor(persistedChild) };
    }
    if (!parentOwner) return { kind: 'direct', route: this.routeFor(persistedChild) };

    const terminalManagers: OrphanedTerminalManager[] = [];
    let firstNotice: OrphanedChildNotice | undefined;
    let firstManager: AgentJob | undefined;
    let currentJob = persistedChild;
    const visitedJobIds = new Set([persistedChild.jobId]);

    while (parentOwner) {
      const manager = await this.withPersistedLineage(parentOwner.job);
      const managerTask = manager?.tasks[parentOwner.taskIndex];
      if (!manager || !managerTask || visitedJobIds.has(manager.jobId)) return { kind: 'unavailable', capture: this.capture(firstNotice, firstManager, terminalManagers) };

      if (this.isEligible(manager, managerTask)) {
        return terminalManagers.length
          ? { kind: 'orphaned', route: this.routeFor(currentJob), capture: this.capture(firstNotice, firstManager, terminalManagers) }
          : { kind: 'direct', route: this.routeFor(currentJob) };
      }

      visitedJobIds.add(manager.jobId);
      const managerThreadId = currentJob.parentThreadId;
      if (!managerThreadId) return { kind: 'unavailable', capture: this.capture(firstNotice, firstManager, terminalManagers) };
      const notice: OrphanedChildNotice = {
        childJobId: child.jobId,
        taskIndex,
        managerThreadId,
        managerStatus: manager.status === 'running' || manager.status === 'parked' ? managerTask.status : manager.status,
        managerJobStatus: manager.status,
        managerTaskStatus: managerTask.status,
        results,
        recordedAt: this.clock(),
      };
      // Audit persistence is deliberately independent from delivery. A duplicate notice must not
      // suppress a retry whose inbox insertion or wake failed after this write succeeded.
      await this.jobs.appendOrphanNotice(manager.jobId, notice);
      terminalManagers.push({ job: manager, taskIndex: parentOwner.taskIndex, jobStatus: manager.status, taskStatus: managerTask.status });
      firstNotice ??= notice;
      firstManager ??= manager;

      if (!manager.parentThreadId) return { kind: 'unavailable', capture: this.capture(firstNotice, firstManager, terminalManagers) };
      const nextOwner = await this.jobs.findPersistedTaskByThread(manager.parentThreadId);
      if (!this.parentMatches(manager, nextOwner)) {
        return !nextOwner && this.isRootParent(manager)
          ? { kind: 'orphaned', route: this.routeFor(manager), capture: this.capture(firstNotice, firstManager, terminalManagers) }
          : { kind: 'unavailable', capture: this.capture(firstNotice, firstManager, terminalManagers) };
      }
      if (!nextOwner) return { kind: 'orphaned', route: this.routeFor(manager), capture: this.capture(firstNotice, firstManager, terminalManagers) };

      currentJob = manager;
      parentOwner = nextOwner;
    }

    return { kind: 'unavailable', capture: this.capture(firstNotice, firstManager, terminalManagers) };
  }

  private async withPersistedLineage(job: AgentJob): Promise<AgentJob | undefined> {
    const lineage = await this.jobs.findPersistedParentLineage(job.jobId);
    if (!lineage) return undefined;
    if ((job.parentChannel !== undefined && job.parentChannel !== lineage.parentChannel) ||
        (job.parentThreadId !== undefined && job.parentThreadId !== lineage.parentThreadId) ||
        (job.parentJobId !== undefined && job.parentJobId !== lineage.parentJobId) ||
        (job.parentTaskIndex !== undefined && job.parentTaskIndex !== lineage.parentTaskIndex)) return undefined;
    return {
      ...job,
      parentChannel: lineage.parentChannel ?? undefined,
      parentThreadId: lineage.parentThreadId ?? undefined,
      parentJobId: lineage.parentJobId,
      parentTaskIndex: lineage.parentTaskIndex,
    };
  }

  private parentMatches(job: AgentJob, owner: { job: AgentJob; taskIndex: number } | undefined): boolean {
    if (job.parentJobId === null && job.parentTaskIndex === null) return owner === undefined;
    if (job.parentJobId === null || job.parentTaskIndex === null || job.parentJobId === undefined || job.parentTaskIndex === undefined) return false;
    const task = owner?.job.tasks[owner.taskIndex];
    return Boolean(owner && task && task.threadId === job.parentThreadId && owner.job.jobId === job.parentJobId && owner.taskIndex === job.parentTaskIndex);
  }

  private isRootParent(job: AgentJob): boolean {
    return job.parentJobId === null && job.parentTaskIndex === null;
  }

  private isEligible(job: AgentJob, task: AgentJobTask): boolean {
    return (job.status === 'running' || job.status === 'parked') &&
      (task.status === 'queued' || task.status === 'running' || task.status === 'parked');
  }

  private routeFor(job: AgentJob): { channel: string; threadId: string } {
    return { channel: job.parentChannel || 'sulla-desktop', threadId: job.parentThreadId! };
  }

  private capture(
    notice: OrphanedChildNotice | undefined,
    manager: AgentJob | undefined,
    terminalManagers: OrphanedTerminalManager[],
  ): OrphanedChildCapture | undefined {
    return notice && manager ? { notice, manager, managerTaskIndex: terminalManagers[0].taskIndex, terminalManagers: [...terminalManagers] } : undefined;
  }
}
