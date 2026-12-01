// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getJob } from '../agents/jobRegistry';
import { BaseTool } from '../base';
import type { ChatHeartbeatRoute } from '../../services/ChatHeartbeatAuthority';
import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';

export abstract class ChatHeartbeatTool extends BaseTool {
  protected async resolveScope(): Promise<{ threadId: string; route: ChatHeartbeatRoute }> {
    const metadata = (this.state as any)?.metadata as Record<string, any> | undefined;
    const stateThread = String(metadata?.threadId || '').trim();
    const executionThread = String(this.executionContext?.thread_id || '').trim();
    if (stateThread && executionThread && stateThread !== executionThread) {
      throw new Error('Heartbeat tool thread context does not match.');
    }
    const threadId = stateThread || executionThread;
    if (!threadId) {
      throw new Error('This tool must be called from a chat thread or delegated agent task.');
    }

    const executionJobId = String(this.executionContext?.job_id || '').trim();
    const modelDecisionTask = metadata?.modelDecisionTask;
    const taskReference = executionJobId
      ? { jobId: executionJobId, taskIndex: this.executionContext?.task_index }
      : modelDecisionTask?.threadId === threadId
        ? { jobId: String(modelDecisionTask.jobId || '').trim(), taskIndex: modelDecisionTask.taskIndex }
        : undefined;
    let job: Awaited<ReturnType<typeof getJob>>;
    let taskIndex = -1;
    if (taskReference?.jobId) {
      const candidate = await getJob(taskReference.jobId);
      const explicitTaskIndex = Number.isInteger(taskReference.taskIndex) ? Number(taskReference.taskIndex) : undefined;
      const candidateIndex = explicitTaskIndex !== undefined
        ? (explicitTaskIndex >= 0 && candidate?.tasks[explicitTaskIndex]?.threadId === threadId ? explicitTaskIndex : -1)
        : candidate?.tasks.findIndex(task => task.threadId === threadId) ?? -1;
      if (candidate && candidateIndex >= 0) {
        job = candidate;
        taskIndex = candidateIndex;
      }
    }
    if (taskReference?.jobId && !job) throw new Error('This tool is scoped to the exact delegated task thread.');
    // Job/task markers are persisted with a thread and can outlive a delegated
    // run when that thread is reused as a top-level chat. A top-level caller is
    // delegated only while the exact referenced task is still open.
    const isTopLevelChat = metadata?.isSubAgent === false
      && Number(metadata?.subAgentDepth ?? 0) === 0
      && !String(metadata?.managerThreadId ?? '').trim();
    if (!executionJobId && isTopLevelChat && job && (!['running', 'parked'].includes(job.status)
        || taskIndex < 0 || !['running', 'parked'].includes(job.tasks[taskIndex]?.status))) {
      job = undefined;
      taskIndex = -1;
    }
    if (job && (!['running', 'parked'].includes(job.status)
        || taskIndex < 0 || !['running', 'parked'].includes(job.tasks[taskIndex]?.status))) {
      throw new Error('This delegated task is no longer open.');
    }

    return {
      threadId,
      route: {
        minimumMinutes: 1,
        channel: job?.parentChannel || String(metadata?.wsChannel || '').trim() || 'sulla-desktop',
        target: job ? { jobId: job.jobId, taskIndex } : undefined,
      },
    };
  }

  protected report(status: ChatHeartbeatStatus): string {
    return JSON.stringify({
      enabled: status.enabled, intervalMinutes: status.intervalMinutes, nextAt: status.nextAt,
      paused: status.paused ?? false, actor: status.actor ?? null, changedAt: status.changedAt ?? null,
      expiresAt: status.enabled ? status.expiresAt : null,
    });
  }
}
