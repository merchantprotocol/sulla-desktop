// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { AgentJob, AgentJobTask, AgentParentLifecycleNotice } from '../../tools/agents/jobRegistry';

/** Atomically turns a real child-state transition into a content-safe parent outbox notice. */
export class AgentParentLifecycleTransitionCapture {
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
      if (!notice) return task;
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
      if (typeof task.wakeAt === 'number' && Number.isFinite(task.wakeAt)) return false;
      if (/^empty wake turn; parked with (\d+) live children$/.test(task.waitReason ?? '') || (job.waitingOnChildren ?? 0) > 0) return false;
      return true;
    }
    return !['queued', 'running'].includes(task.status);
  }

  private parentLifecycleNotice(task: AgentJobTask, channel: string, threadId: string): AgentParentLifecycleNotice {
    const status = String(task.status);
    const state = this.safeLifecycleState(status);
    const reason = this.lifecycleReason(state, task);
    const deliverAfter = state === 'stopped' ? undefined
      : state === 'failed' || task.returnedAt ? this.clock() + 250 : undefined;
    return {
      id: this.idGenerator(), channel, threadId, state, reason: reason.code,
      ...(reason.dependency ? { dependency: reason.dependency } : {}),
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

  private lifecycleReason(state: AgentParentLifecycleNotice['state'], task: AgentJobTask): {
    code: AgentParentLifecycleNotice['reason']; dependency?: AgentParentLifecycleNotice['dependency'];
  } {
    if (state === 'parked') {
      const childWait = /^empty wake turn; parked with (\d+) live children$/.exec(task.waitReason ?? '');
      if (childWait) return { code: 'waiting-on-children', dependency: { kind: 'live-children', count: Number(childWait[1]) } };
      if (typeof task.wakeAt === 'number' && Number.isFinite(task.wakeAt)) return { code: 'scheduled-wait' };
      return { code: 'unknown' };
    }
    return { code: state === 'unknown' ? 'unknown' : state };
  }
}
