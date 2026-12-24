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
  private static readonly NON_NEGATIVE_INTEGER = /^\d+$/;

  constructor(private readonly jobs?: LifecycleJobLookup) {}

  isNoticeObsolete(
    job: AgentJob | undefined,
    taskIndex: number | undefined,
    noticeState?: string,
    noticeGeneration?: number,
  ): boolean {
    if (!job) return true;
    if (typeof taskIndex !== 'number' || !Number.isInteger(taskIndex) || taskIndex < 0) return false;
    const task = job.tasks[taskIndex];
    if (!task) return true;
    if (task.status === 'completed' || (task.status === 'error' && task.completion?.status === 'completed')) return true;
    if (noticeGeneration !== undefined && (task.generation ?? 1) > noticeGeneration) return true;
    const lifecycleOwnsStoppedNotice = noticeState === 'stopped' && task.parentLifecycleWakeOwner === 'lifecycle';
    if (Boolean(task.completionDeliveredAt) && !lifecycleOwnsStoppedNotice) return true;
    if (noticeState && ['parked', 'blocked', 'paused'].includes(noticeState)) return String(task.status) !== noticeState;
    if (noticeState && ['stopped', 'failed', 'lost'].includes(noticeState)) return ['running', 'queued'].includes(String(task.status));
    return false;
  }

  async isInboxEntryObsolete(entry: AgentInboxEntry): Promise<boolean> {
    if (entry.envelope.kind !== 'parent') return false;
    if (entry.envelope.ids.parentLifecycleNotice !== true) return false;
    const jobId = typeof entry.envelope.ids.jobId === 'string' ? entry.envelope.ids.jobId.trim() : '';
    if (!jobId || !this.jobs) return false;
    const taskIndex = this.parseTaskIndex(entry.envelope.ids.taskIndex);
    if (taskIndex === undefined) return false;
    const stateMatch = /entered the ([a-z-]+) state\./.exec(entry.envelope.body);
    const genMatch = /generation:\s*(\d+)/.exec(entry.envelope.body);
    const noticeGeneration = genMatch ? Number(genMatch[1]) : undefined;
    try {
      const job = await this.jobs.job(jobId);
      return this.isNoticeObsolete(
        job,
        taskIndex,
        stateMatch?.[1],
        noticeGeneration !== undefined && Number.isSafeInteger(noticeGeneration) ? noticeGeneration : undefined,
      );
    } catch {
      // Fail open on transient lookup failures so live notices are never silently discarded.
      return false;
    }
  }

  private parseTaskIndex(raw: unknown): number | undefined {
    if (typeof raw === 'number') {
      return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
    }
    if (typeof raw === 'string' && AgentParentLifecycleStalenessPolicy.NON_NEGATIVE_INTEGER.test(raw)) {
      const parsed = Number(raw);
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
    }
    return undefined;
  }
}
