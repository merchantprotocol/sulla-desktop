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
  findPersistedTaskByIdentity(jobId: string, taskIndex: number, threadId: string): Promise<{ job: AgentJob; taskIndex: number } | undefined>;
  hasPersistedTaskThread(threadId: string): Promise<boolean>;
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

    const parent = await this.findPersistedParent(persistedChild);
    if (!parent.matches) return { kind: 'unavailable' };
    let parentOwner = parent.owner;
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
      // suppress a retry whose inbox insertion or wake failed after this write succeeded, and a
      // cache-refresh failure after the audit write must not suppress an eligible ancestor route.
      try {
        await this.jobs.appendOrphanNotice(manager.jobId, notice);
      } catch (error) {
        console.warn(`[OrphanedChildResultService] audit append/refresh failed for ${ manager.jobId }; continuing route:`, error);
      }
      terminalManagers.push({ job: manager, taskIndex: parentOwner.taskIndex, jobStatus: manager.status, taskStatus: managerTask.status });
      firstNotice ??= notice;
      firstManager ??= manager;

      const nextParent = await this.findPersistedParent(manager);
      if (!nextParent.matches) return { kind: 'unavailable', capture: this.capture(firstNotice, firstManager, terminalManagers) };
      const nextOwner = nextParent.owner;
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

  private async findPersistedParent(job: AgentJob): Promise<{ owner?: { job: AgentJob; taskIndex: number }; matches: boolean }> {
    if (!job.parentThreadId) return { matches: false };
    if (this.isRootParent(job)) {
      return { matches: !(await this.jobs.hasPersistedTaskThread(job.parentThreadId)) };
    }
    if (!job.parentJobId || job.parentTaskIndex === null || job.parentTaskIndex === undefined) return { matches: false };
    const owner = await this.jobs.findPersistedTaskByIdentity(job.parentJobId, job.parentTaskIndex, job.parentThreadId);
    const task = owner?.job.tasks[owner.taskIndex];
    return {
      owner,
      matches: Boolean(owner && task && owner.job.jobId === job.parentJobId && owner.taskIndex === job.parentTaskIndex && task.threadId === job.parentThreadId),
    };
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
