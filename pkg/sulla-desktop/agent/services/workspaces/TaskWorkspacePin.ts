// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LaunchWorkspaceRequest } from './LaunchWorkspaceDecider';
import type { WorkspaceNeedDecision } from './WorkspaceNeedPolicy';

export type PinnedWorkspaceMode = 'shared' | 'sandboxed';

/** The job task fields this class reads (AgentJobTask). */
export interface TaskWorkspaceRecord {
  workspaceDecision?: WorkspaceNeedDecision;
  workspaceMode?:     PinnedWorkspaceMode;
}

/** LaunchWorkspaceDecider (or a fake). */
export interface TaskWorkspaceDecisionSource {
  decide(request: LaunchWorkspaceRequest): Promise<WorkspaceNeedDecision>;
}

/** Writes job task fields (the job registry's `updateJobTask`). */
export interface TaskWorkspaceStore {
  update(jobId: string, taskIndex: number, patch: TaskWorkspaceRecord): Promise<unknown>;
}

export interface TaskWorkspaceTarget { jobId: string; taskIndex: number }

/**
 * Keeps one delegated task on one workspace for its whole life. The FIRST
 * launch decides (LaunchWorkspaceDecider) and stores the decision on the job
 * task; every later launch of that task (park/wake, dormant or tab wake,
 * restart recovery, reopen) reuses it instead of deciding again, so an
 * edited agent definition or a changed default cannot move a running task
 * to another repo, branch or mode. The mode its first lifecycle actually ran
 * in (`shared`, or `sandboxed` after a logged fallback) is stored too and
 * passed to the launcher as `pinnedWorkspaceMode` on every resume.
 *
 * A failed write keeps the in-process value; the next launch then decides
 * again, as before this class existed.
 */
export class TaskWorkspacePin {
  constructor(private readonly decider: TaskWorkspaceDecisionSource, private readonly store: TaskWorkspaceStore) {}

  /** The task's stored decision, else a fresh one (stored). */
  async decision(target: TaskWorkspaceTarget, task: TaskWorkspaceRecord | undefined, request: LaunchWorkspaceRequest): Promise<WorkspaceNeedDecision> {
    const stored = this.validDecision(task?.workspaceDecision);
    if (stored) return stored;
    const decided = await this.decider.decide(request);
    await this.store.update(target.jobId, target.taskIndex, { workspaceDecision: decided }).catch(() => undefined);
    return decided;
  }

  /** The stored first-lifecycle mode; `undefined` for a first launch (or a legacy task). */
  pinned(task: TaskWorkspaceRecord | undefined): PinnedWorkspaceMode | undefined {
    const mode = task?.workspaceMode;
    return mode === 'shared' || mode === 'sandboxed' ? mode : undefined;
  }

  /** Stores the first lifecycle's mode unless one is stored; returns the pinned mode. */
  async pin(target: TaskWorkspaceTarget, task: TaskWorkspaceRecord | undefined, lifecycleMode: PinnedWorkspaceMode | undefined): Promise<PinnedWorkspaceMode> {
    const existing = this.pinned(task);
    if (existing) return existing;
    const mode: PinnedWorkspaceMode = lifecycleMode === 'shared' ? 'shared' : 'sandboxed';
    await this.store.update(target.jobId, target.taskIndex, { workspaceMode: mode }).catch(() => undefined);
    return mode;
  }

  private validDecision(value: unknown): WorkspaceNeedDecision | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const decision = value as Partial<WorkspaceNeedDecision> & { repo?: unknown };
    if (typeof decision.rule !== 'string' || typeof decision.reason !== 'string') return undefined;
    if (decision.mode === 'none' || decision.mode === 'sandboxed') return decision as WorkspaceNeedDecision;
    if (decision.mode === 'shared' && typeof decision.repo === 'string' && decision.repo) return decision as WorkspaceNeedDecision;
    return undefined;
  }
}
