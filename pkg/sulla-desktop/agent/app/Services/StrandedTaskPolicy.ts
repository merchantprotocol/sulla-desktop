// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobTask } from '../../tools/agents/jobRegistry';

export type StrandedVerdictKind = 'container-gone' | 'lifecycle-not-live' | 'tab-runtime-gone';

export interface StrandedVerdict {
  kind: StrandedVerdictKind;
  reason: string;
}

export interface ContainerStrandedInput {
  taskKey: string;
  task: AgentJobTask;
  isTab?: boolean;
  startedAt: number;
  now: number;
  containerLive: boolean | undefined;
  lifecycleLive: boolean | undefined;
  /** Tri-state runtime ownership for tab tasks (`false` = confirmed dead runtime). */
  tabRuntimeLive?: boolean | undefined;
  /** True when the task has an open pending decision card or is waiting for human input. */
  waitingOnDecision?: boolean;
  recovering: boolean;
  startupGraceMs: number;
  /** True while a graph for this task is live in this process (a turn may be recovering in place). */
  hasLiveGraph?: boolean;
  /** Latest process-local RunActivity for this task (model/tool action), if any. */
  lastRunActivityAt?: number;
  /** RunActivity newer than this protects the task: its runner is still alive. */
  recentActivityMs?: number;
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
   * Parked tasks (including agents/wait with a future wakeAt), queued tasks, blocked tasks,
   * tasks waiting on a pending decision, tasks actively booting/rebuilding their container,
   * tasks with a live graph or recent RunActivity, and tasks with a live container are never flagged.
   *
   * Tab tasks (`isTab: true`) are never flagged solely because an idle container was reaped
   * (`CONVERSATION_CONTAINER_IDLE_MS`); they are flagged only when `tabRuntimeLive === false`
   * confirms no live runtime owns the thread anymore.
   */
  assessContainerLiveness(input: ContainerStrandedInput): StrandedVerdict | null {
    const {
      taskKey,
      task,
      isTab = false,
      startedAt,
      now,
      containerLive,
      lifecycleLive,
      tabRuntimeLive,
      waitingOnDecision = false,
      recovering,
      startupGraceMs,
    } = input;
    if (task.status === 'parked' || (task.wakeAt !== undefined && task.wakeAt > now)) return null;
    if (task.status === 'queued' || task.status === 'blocked') return null;
    if (waitingOnDecision) return null;
    if (recovering) return null;
    // A live graph or recent RunActivity means a runner still owns the task: a container
    // that died mid-turn is being recovered in place, possibly before recover() has taken
    // its registry hold. Flagging it now would race that recovery.
    if (input.hasLiveGraph) return null;
    if (input.lastRunActivityAt !== undefined && input.recentActivityMs !== undefined
        && now - input.lastRunActivityAt < input.recentActivityMs) return null;

    if (containerLive === true) {
      this.recordLive(taskKey, now);
    }

    if (isTab) {
      if (containerLive === true || containerLive === undefined) return null;
      if (tabRuntimeLive !== false) return null;

      const pastGrace = this.wasObservedLive(taskKey)
        || task.workspaceMode !== undefined
        || now - startedAt >= startupGraceMs;
      if (!pastGrace) return null;

      if (lifecycleLive === false) {
        return {
          kind: 'lifecycle-not-live',
          reason: 'lost: tab runtime and workspace container lifecycle are no longer live',
        };
      }

      if (task.runLocation === 'container') {
        return {
          kind: 'tab-runtime-gone',
          reason: 'lost: tab runtime is no longer live and workspace container is gone',
        };
      }

      return null;
    }

    if (lifecycleLive === false) {
      return {
        kind: 'lifecycle-not-live',
        reason: 'lost: workspace container lifecycle is no longer live',
      };
    }

    if (task.runLocation !== 'container') return null;
    if (containerLive === undefined || containerLive === true) return null;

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
