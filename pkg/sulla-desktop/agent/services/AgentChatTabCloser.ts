// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Closes a delegated task's chat tab when its job returns its contract or is
 * stopped/killed, and releases the job's agent foreground lease.
 *
 * Only the tab closes: the thread and its history stay, and the human (or an
 * agent via promote_to_tab) can reopen it. The renderer decides the rest: it
 * closes only agent-opened tabs (a tab the human opened with "Open in tab"
 * stays), and never moves the active tab unless the closed tab was active.
 */

import { AgentForegroundTabLeaseRegistry, type AgentForegroundTabLease } from './AgentForegroundTabLease';
import { sendAgentCommand } from './AgentTabOpener';
import { FilesSurfaceService } from '@pkg/main/filesSurface/FilesSurfaceService';

import type { AgentJob } from '../tools/agents/jobRegistry';

export type AgentChatTabCloseReason = 'returned' | 'stopped';

/** Sends one `agent-command` to the agent window; false when no window is open. */
export type AgentWindowCommandSender = (payload: Record<string, unknown>) => boolean;

export type ClosableAgentJob = Pick<AgentJob, 'jobId' | 'visibility' | 'tasks'>;

export class AgentChatTabCloser {
  static readonly COMMAND = 'close-agent-chat-tab';

  constructor(
    private readonly send: AgentWindowCommandSender = sendAgentCommand,
    private readonly lease: () => AgentForegroundTabLease = () => AgentForegroundTabLeaseRegistry.get(),
  ) {}

  /** The renderer key of a task's tab: a tab job's id, or `<jobId>#<taskIndex>` for a promoted hidden task. */
  static contractId(job: Pick<AgentJob, 'jobId' | 'visibility'>, taskIndex: number): string {
    return job.visibility === 'tab' ? job.jobId : `${ job.jobId }#${ taskIndex }`;
  }

  /** Close one task's tab (if it has one) and free the job's foreground slot. Returns true when a close was sent. */
  closeTask(job: ClosableAgentJob, taskIndex: number, reason: AgentChatTabCloseReason): boolean {
    this.lease().releaseHolder(job.jobId);
    const taskCallerId = AgentChatTabCloser.filesSurfaceCallerId(job.jobId, taskIndex);
    this.lease().releaseHolder(taskCallerId);
    const task = job.tasks[taskIndex];
    FilesSurfaceService.getInstance().closeCaller(taskCallerId);
    if (task?.threadId) {
      this.lease().releaseHolder(task.threadId);
      FilesSurfaceService.getInstance().closeCaller(task.threadId);
    }
    if (!task?.threadId) return false;
    if (job.visibility !== 'tab' && task.promotedToTab !== true) return false;
    return this.send({
      command:    AgentChatTabCloser.COMMAND,
      contractId: AgentChatTabCloser.contractId(job, taskIndex),
      threadId:   task.threadId,
      reason,
    });
  }

  /** Close every task tab of a job (stop/kill of the whole job). */
  closeJob(job: ClosableAgentJob, reason: AgentChatTabCloseReason): number {
    this.lease().releaseHolder(job.jobId);
    return job.tasks.reduce((sent, _task, index) => sent + (this.closeTask(job, index, reason) ? 1 : 0), 0);
  }

  /** Hidden Files surfaces are scoped per task, including siblings in one job. */
  static filesSurfaceCallerId(jobId: string, taskIndex: number): string {
    return `${ jobId }#${ taskIndex }`;
  }
}
