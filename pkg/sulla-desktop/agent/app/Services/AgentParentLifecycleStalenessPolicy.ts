// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentInboxEntry } from '../../services/AgentInbox';
import type { AgentJob } from '../../tools/agents/jobRegistry';

export interface LifecycleJobLookup {
  job(jobId: string): Promise<AgentJob | undefined>;
}

/** Determines whether a parent lifecycle notice has already been superseded by newer child state. */
export class AgentParentLifecycleStalenessPolicy {
  constructor(private readonly jobs?: LifecycleJobLookup) {}

  isNoticeObsolete(
    job: AgentJob | undefined,
    taskIndex: number | undefined,
    noticeState?: string,
    noticeGeneration?: number,
  ): boolean {
    if (!job) return true;
    if (taskIndex === undefined || !job.tasks[taskIndex]) return true;
    const task = job.tasks[taskIndex];
    if (task.status === 'completed' || (task.status === 'error' && task.completion?.status === 'completed') || Boolean(task.completionDeliveredAt)) return true;
    if (noticeGeneration !== undefined && (task.generation ?? 1) > noticeGeneration) return true;
    if (noticeState && ['parked', 'blocked', 'paused'].includes(noticeState)) return String(task.status) !== noticeState;
    if (noticeState && ['stopped', 'failed', 'lost'].includes(noticeState)) return ['running', 'queued'].includes(String(task.status));
    return false;
  }

  async isInboxEntryObsolete(entry: AgentInboxEntry): Promise<boolean> {
    if (entry.envelope.ids.parentLifecycleNotice !== true) return false;
    const jobId = entry.envelope.ids.jobId;
    if (!jobId || !this.jobs) return false;
    const stateMatch = /entered the ([a-z-]+) state\./.exec(entry.envelope.body);
    const genMatch = /generation:\s*(\d+)/.exec(entry.envelope.body);
    const taskIndex = typeof entry.envelope.ids.taskIndex === 'number' ? entry.envelope.ids.taskIndex : undefined;
    try {
      const job = await this.jobs.job(jobId);
      return this.isNoticeObsolete(
        job,
        taskIndex,
        stateMatch?.[1],
        genMatch ? Number(genMatch[1]) : undefined,
      );
    } catch {
      // Fail open on transient lookup failures so live notices are never silently discarded.
      return false;
    }
  }
}
