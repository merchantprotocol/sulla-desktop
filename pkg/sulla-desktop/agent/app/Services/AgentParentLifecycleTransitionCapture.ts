// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { AgentJob, AgentJobTask, AgentParentLifecycleNotice } from '../../tools/agents/jobRegistry';

/** Atomically turns a real child-state transition into a content-safe parent outbox notice. */
export class AgentParentLifecycleTransitionCapture {
  private static readonly LIVE_CHILDREN_WAIT_REASON = /^empty wake turn; parked with ([1-9]\d*) live children$/;

  constructor(private readonly clock: () => number = Date.now, private readonly idGenerator: () => string = randomUUID) {}

  capture(current: AgentJob, next: AgentJob): AgentJob {
    const channel = next.parentChannel?.trim();
    const threadId = next.parentThreadId?.trim();
    if (!channel || !threadId) return next;

    let captured = false;
    const tasks = next.tasks.map((task, taskIndex) => {
      const previous = current.tasks[taskIndex];
      if (!previous || previous.status === task.status || !this.isNonprogressingTaskState(task, next)
        || task.completion || task.completionDeliveredAt || next.results[taskIndex]) return task;

      const notice = this.parentLifecycleNotice(task, channel, threadId);
      captured = true;
      return {
        ...task,
        ...(notice.state === 'stopped' ? { parentLifecycleWakeOwner: 'lifecycle' as const } : {}),
        parentLifecycleNotices: [...(task.parentLifecycleNotices ?? []), notice],
      };
    });
    return captured ? { ...next, tasks } : next;
  }

  private isNonprogressingTaskState(task: AgentJobTask, job: AgentJob): boolean {
    // Completed returns (including legacy error-shaped completed results) have their own durable
    // completion handoff and must never create a second lifecycle wake.
    if (task.status === 'completed' || (task.status === 'error' && task.completion?.status === 'completed')) return false;
    if (task.status === 'parked') {
      // Routine self-waking parks (timed wait or waiting on live children) are owned by
      // AgentWakeScheduler / child completions / StrandedManagerDetector; alerting the parent
      // on every park creates noisy wake backlogs whenever the parent is waiting on a decision.
      if (this.hasFutureScheduledWake(task)) return false;
      if (this.isWaitingOnLiveChildren(task, job)) return false;
      return true;
    }
    return !['queued', 'running'].includes(task.status);
  }

  private hasFutureScheduledWake(task: AgentJobTask): boolean {
    return typeof task.wakeAt === 'number' && Number.isFinite(task.wakeAt) && task.wakeAt > this.clock();
  }

  private isWaitingOnLiveChildren(task: AgentJobTask, job: AgentJob): boolean {
    if (AgentParentLifecycleTransitionCapture.LIVE_CHILDREN_WAIT_REASON.test(task.waitReason ?? '')) return true;
    if (task.waitingOnChildren !== undefined) {
      return typeof task.waitingOnChildren === 'number' && Number.isFinite(task.waitingOnChildren) && task.waitingOnChildren > 0;
    }
    return job.tasks.length === 1
      && typeof job.waitingOnChildren === 'number'
      && Number.isFinite(job.waitingOnChildren)
      && job.waitingOnChildren > 0;
  }

  private parentLifecycleNotice(task: AgentJobTask, channel: string, threadId: string): AgentParentLifecycleNotice {
    const status = String(task.status);
    const state = this.safeLifecycleState(status);
    const reason = this.lifecycleReason(state);
    const deliverAfter = state === 'stopped' ? undefined
      : state === 'failed' || task.returnedAt ? this.clock() + 250 : undefined;
    return {
      id: this.idGenerator(), channel, threadId, state, reason,
      generation: task.generation ?? 1,
      createdAt: this.clock(),
      ...(deliverAfter !== undefined ? { deliverAfter } : {}),
    };
  }

  private safeLifecycleState(status: string): AgentParentLifecycleNotice['state'] {
    if (status === 'parked' || status === 'blocked' || status === 'stopped' || status === 'paused' || status === 'lost') return status;
    if (status === 'error' || status === 'failed') return 'failed';
    return 'unknown';
  }

  private lifecycleReason(state: AgentParentLifecycleNotice['state']): AgentParentLifecycleNotice['reason'] {
    return state === 'parked' || state === 'unknown' ? 'unknown' : state;
  }
}
