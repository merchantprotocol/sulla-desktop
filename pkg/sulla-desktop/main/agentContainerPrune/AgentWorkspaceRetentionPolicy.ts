// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DEFAULT_AGENT_CONTAINER_RETENTION_MS } from './AgentContainerPruneConfig';

import type {
  AgentContainerPrunePath,
  AgentWorkspaceCandidate,
  AgentWorkspaceDelegatedTask,
  AgentWorkspaceRetentionDecision,
} from './AgentContainerPruneTypes';

export const AGENT_WORKSPACE_LAUNCH_GRACE_MS = 10 * 60 * 1_000;
export const AGENT_WORKSPACE_MISSING_JOB_AGE_MS = 7 * 24 * 60 * 60 * 1_000;


/**
 * Pure safety policy for conversation-workspace directories. Only a proven, finished hidden
 * delegated job's directory is ever removable; every other owner is kept.
 */
export class AgentWorkspaceRetentionPolicy {
  private static readonly REOPENABLE_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'blocked']);
  private static readonly TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'blocked', 'error', 'stopped', 'lost', 'failed']);
  private static readonly TERMINAL_JOB_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'stopped']);
  constructor(
    private readonly retentionMs = DEFAULT_AGENT_CONTAINER_RETENTION_MS,
    private readonly launchGraceMs = AGENT_WORKSPACE_LAUNCH_GRACE_MS,
    private readonly missingJobAgeMs = AGENT_WORKSPACE_MISSING_JOB_AGE_MS,
  ) {}

  assess(candidate: AgentWorkspaceCandidate, now: number, _path: AgentContainerPrunePath): AgentWorkspaceRetentionDecision {
    if (!/^[0-9a-f]{32}$/.test(candidate.hash)) return this.keep('invalid-hash');
    if (candidate.unsafe) return this.keep('unsafe-entry');
    // A pre-container-local checkout: leave it to the manual Storage UI.
    if (candidate.legacyRepoPresent) return this.keep('legacy-repo-present');
    if (candidate.referencedByContainer) return this.keep('container-references-workspace');

    const owner = candidate.owner;
    if (owner.kind === 'conversation') return this.keep('conversation-owned');
    if (owner.kind === 'unknown') return this.keep('owner-unknown');
    if (owner.kind === 'lookup-failed') return this.keep('job-state-unknown');

    const mtime = candidate.newestMtimeMs;
    if (mtime === null || !Number.isFinite(mtime) || mtime <= 0) return this.keep('mtime-unknown');
    if (now - mtime < this.launchGraceMs) return this.keep('within-launch-grace');

    if (owner.kind === 'delegated-missing-job') {
      if (now - mtime < this.missingJobAgeMs) return this.keep('job-record-missing-too-young', owner.jobId, owner.taskIndex);

      return this.removable(now - this.missingJobAgeMs, owner.jobId, owner.taskIndex);
    }

    const primary = this.primaryTask(owner.tasks);
    if (!primary) return this.keep('owner-unknown');
    for (const task of owner.tasks) {
      if (!AgentWorkspaceRetentionPolicy.TERMINAL_JOB_STATUSES.has(task.jobStatus)) return this.keep('job-not-terminal', task.jobId, task.taskIndex);
      if (!AgentWorkspaceRetentionPolicy.TERMINAL_TASK_STATUSES.has(task.taskStatus)) return this.keep('task-not-terminal', task.jobId, task.taskIndex);
    }

    // Completed/blocked tasks can be reopened; keep their sessions for the container retention window
    // on both paths. Session homes are small, so disk pressure is no reason to break a reopen.
    if (owner.tasks.some(task => AgentWorkspaceRetentionPolicy.REOPENABLE_TASK_STATUSES.has(task.taskStatus))) {
      // A missing finish time falls back to the directory's last write, the latest evidence of work.
      const finishedAtMs = Math.max(...owner.tasks.map(task => task.finishedAtMs ?? mtime));
      if (now - finishedAtMs < this.retentionMs) return this.keep('reopen-window', primary.jobId, primary.taskIndex);
    }

    return this.removable(now - this.launchGraceMs, primary.jobId, primary.taskIndex);
  }

  private primaryTask(tasks: AgentWorkspaceDelegatedTask[]): AgentWorkspaceDelegatedTask | undefined {
    return [...tasks].sort((left, right) => (right.finishedAtMs ?? 0) - (left.finishedAtMs ?? 0))[0];
  }

  private removable(notModifiedAfterMs: number, jobId: string, taskIndex?: number): AgentWorkspaceRetentionDecision {
    return { remove: true, reason: 'eligible', notModifiedAfterMs, jobId, ...(taskIndex !== undefined ? { taskIndex } : {}) };
  }

  private keep(reason: string, jobId?: string, taskIndex?: number): AgentWorkspaceRetentionDecision {
    return { remove: false, reason, ...(jobId ? { jobId } : {}), ...(taskIndex !== undefined ? { taskIndex } : {}) };
  }
}
