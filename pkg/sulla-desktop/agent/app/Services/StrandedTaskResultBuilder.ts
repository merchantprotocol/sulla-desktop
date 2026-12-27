// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentJobTask } from '../../tools/agents/jobRegistry';

export interface StrandedTaskResult {
  stranded: true;
  reason: string;
  followUpOf: { jobId: string; taskIndex: number };
  branch?: string;
  workspaceRepo?: string;
  workspaceBranch?: string;
  workspacePath?: string;
  workspaceMode?: AgentJobTask['workspaceMode'];
  threadId?: string;
}

/**
 * Builds the durable task patch and secret-free diagnostic log line when a job task is
 * flagged stranded/lost. Preserves branch and workspace metadata so a parent can relaunch
 * from the worker's pushed branch with `followUpOf`.
 */
export class StrandedTaskResultBuilder {
  /** Best known git branch for a task across observed, requested, and workspace-decision fields. */
  branchOf(task: Pick<AgentJobTask, 'branch' | 'workspaceBranch' | 'workspaceDecision'>): string | undefined {
    const decisionBranch = task.workspaceDecision?.mode === 'shared' ? task.workspaceDecision.branch : undefined;
    const candidate = task.branch ?? task.workspaceBranch ?? decisionBranch;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
  }

  /**
   * Builds the task patch for a lost/stranded transition.
   * Keeps `task.completion` unset so parent lifecycle notice capture still fires.
   */
  buildPatch(
    job: Pick<AgentJob, 'jobId'>,
    task: AgentJobTask,
    taskIndex: number,
    reason: string,
    finishedAt: number,
  ): Partial<AgentJobTask> {
    const branch = this.branchOf(task);
    const result = task.result !== undefined
      ? task.result
      : this.resumableResult(job.jobId, task, taskIndex, reason, branch);

    return {
      status: 'error',
      summary: reason,
      finishedAt,
      ...(branch && !task.branch ? { branch } : {}),
      result,
    };
  }

  /** Secret-free diagnostic line logged when a job task is flagged stranded/lost. */
  diagnosticLogLine(
    job: Pick<AgentJob, 'jobId' | 'visibility'>,
    task: Pick<AgentJobTask, 'visibility' | 'promotedToTab' | 'runLocation' | 'branch' | 'workspaceBranch' | 'workspaceDecision'>,
    taskIndex: number,
    reasonCode: string,
  ): string {
    const visibility = job.visibility === 'tab' || task.visibility === 'tab' || task.promotedToTab === true ? 'tab' : 'hidden';
    const branch = this.branchOf(task) ?? 'none';
    const runLocation = task.runLocation ?? 'unknown';
    return `[AgentLivenessReconciler] Flagged job ${ job.jobId }#${ taskIndex } as stranded (visibility=${ visibility }, runLocation=${ runLocation }, reason=${ reasonCode }, branch=${ branch })`;
  }

  private resumableResult(
    jobId: string,
    task: AgentJobTask,
    taskIndex: number,
    reason: string,
    branch: string | undefined,
  ): StrandedTaskResult {
    const workspaceRepo = task.workspaceRepo
      ?? (task.workspaceDecision?.mode === 'shared' ? task.workspaceDecision.repo : undefined);
    return {
      stranded: true,
      reason,
      followUpOf: { jobId, taskIndex },
      ...(branch ? { branch } : {}),
      ...(workspaceRepo ? { workspaceRepo } : {}),
      ...(task.workspaceBranch ? { workspaceBranch: task.workspaceBranch } : {}),
      ...(task.workspacePath ? { workspacePath: task.workspacePath } : {}),
      ...(task.workspaceMode ? { workspaceMode: task.workspaceMode } : {}),
      ...(task.threadId ? { threadId: task.threadId } : {}),
    };
  }
}
