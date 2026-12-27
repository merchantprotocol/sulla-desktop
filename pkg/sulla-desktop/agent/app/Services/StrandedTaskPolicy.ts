// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobTask } from '../../tools/agents/jobRegistry';

export type StrandedVerdictKind = 'container-gone' | 'lifecycle-not-live';

export interface StrandedVerdict {
  kind: StrandedVerdictKind;
  reason: string;
}

export interface ContainerStrandedInput {
  taskKey: string;
  task: AgentJobTask;
  startedAt: number;
  now: number;
  containerLive: boolean | undefined;
  lifecycleLive: boolean | undefined;
  recovering: boolean;
  startupGraceMs: number;
}

/**
 * Pure policy and per-instance live-container observation cache for detecting stranded tasks
 * whose workspace container or capability lifecycle is gone.
 */
export class StrandedTaskPolicy {
  private readonly observedLiveAt = new Map<string, number>();

  /** True when a task was settled as stranded/lost (either status 'lost' or error with 'lost:' reason). */
  static isStrandedTask(job: Pick<AgentJob, 'error'>, task: Pick<AgentJobTask, 'status' | 'summary'>): boolean {
    if (task.status === 'lost') return true;
    if (task.status !== 'error') return false;
    return Boolean(task.summary?.startsWith('lost:') || job.error?.startsWith('lost:'));
  }

  /** True when a previously stranded task has already been transitioned to 'stopped'. */
  static isStoppedStrandedTask(job: Pick<AgentJob, 'error'>, task: Pick<AgentJobTask, 'status' | 'summary'>): boolean {
    return task.status === 'stopped' && Boolean(task.summary?.startsWith('lost:') || job.error?.startsWith('lost:'));
  }

  /** True when a job (or any of its tasks) carries a stranded/lost disposition. */
  static isStrandedJob(job: Pick<AgentJob, 'status' | 'error' | 'tasks'>): boolean {
    if (job.error?.startsWith('lost:')) return true;
    return job.tasks.some(task => StrandedTaskPolicy.isStrandedTask(job, task));
  }

  /** Record a live container observation so later disappearance is detected on the very next tick. */
  recordLive(taskKey: string, now: number): void {
    this.observedLiveAt.set(taskKey, now);
  }

  wasObservedLive(taskKey: string): boolean {
    return this.observedLiveAt.has(taskKey);
  }

  clear(taskKey: string): void {
    this.observedLiveAt.delete(taskKey);
  }

  /**
   * Decides whether a live task is stranded because its container or lifecycle is no longer live.
   * Parked tasks (including agents/wait with a future wakeAt), queued tasks, tasks actively
   * rebuilding their container, and tasks with a live container are never flagged.
   */
  assessContainerLiveness(input: ContainerStrandedInput): StrandedVerdict | null {
    const { taskKey, task, startedAt, now, containerLive, lifecycleLive, recovering, startupGraceMs } = input;
    if (task.status === 'parked' || (task.wakeAt !== undefined && task.wakeAt > now)) return null;
    if (task.status === 'queued') return null;
    if (recovering) return null;

    if (lifecycleLive === false) {
      return {
        kind: 'lifecycle-not-live',
        reason: 'lost: workspace container lifecycle is no longer live',
      };
    }

    if (task.runLocation !== 'container') return null;
    if (containerLive === undefined) return null;
    if (containerLive === true) {
      this.recordLive(taskKey, now);
      return null;
    }

    const containerStarted = this.wasObservedLive(taskKey)
      || task.workspaceMode !== undefined
      || now - startedAt >= startupGraceMs;
    if (!containerStarted) return null;

    return {
      kind: 'container-gone',
      reason: 'lost: workspace container is gone',
    };
  }
}
