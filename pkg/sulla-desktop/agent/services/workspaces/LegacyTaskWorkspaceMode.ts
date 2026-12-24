// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PinnedWorkspaceMode } from './TaskWorkspacePin';

/** The job task fields this class reads (AgentJobTask). */
export interface LegacyTaskRecord {
  status?:             string;
  startedAt?: number;
  lastState?: unknown;
}

/** What the caller knows about the task's earlier lifecycles. */
export interface LegacyTaskEvidence {
  /** The job task as stored BEFORE this launch wrote to it. */
  task?:                     LegacyTaskRecord;
  /** This launch is a wake of an existing task (retained container, park, dormant owner). */
  recoverExistingWorkspace?: boolean;
  /** The thread already carries a delegated container persistence key (written by an earlier runner). */
  containerPersistenceKey?:  boolean;
  /** The thread already holds an assistant turn, so a container ran it. */
  priorAssistantTurn?:       boolean;
  /** The job's restart-recovery attempts (`AgentJob.restartResumeCount`): a resumed job already ran. */
  jobRestartResumeCount?:    number;
  /**
   * The task's own session (`jobId#taskIndex`) still holds the writer lease of
   * its stored shared decision (SharedWorkspaceHolderEvidence): an earlier
   * lifecycle ran shared and only its pin write failed.
   */
  sharedLeaseHeld?:          boolean;
  /**
   * Tab tasks are created `running` with `startedAt` set before their first
   * container exists, so those two fields are not history for them.
   */
  createdRunning?:           boolean;
}

/**
 * The upgrade rule for a task with no pinned workspace mode. Every task that
 * ran before shared workspaces shipped ran sandboxed in its own container and
 * stored neither `workspaceMode` nor `workspaceDecision`. Deciding such a task
 * again could move it into a fresh shared worktree and silently abandon its
 * sandboxed container's unpushed work, or refuse its resume until it fails.
 *
 * So an unpinned task with any lifecycle history is pinned `sandboxed`: it
 * never joins, never attaches a worktree and never throws for the workspace.
 * Only a truly fresh first launch (no history) may decide `shared`. A stored
 * pin always wins. An unpinned task whose own session still holds its shared
 * writer lease resolves `shared` (its `shared` pin write failed); that is the
 * only way an unpinned task with history resolves `shared`. Stateless; used by spawn_agent, the WebSocket
 * dormant/tab/restart wake path and the launcher.
 */
export class LegacyTaskWorkspaceMode {
  /** The mode to launch with: the stored pin, `sandboxed` for an unpinned task with history, else `undefined` (a fresh first launch decides). */
  resolve(pinned: PinnedWorkspaceMode | undefined, evidence: LegacyTaskEvidence): PinnedWorkspaceMode | undefined {
    if (pinned === 'shared' || pinned === 'sandboxed') return pinned;
    if (evidence.sharedLeaseHeld) return 'shared';
    return this.hasHistory(evidence) ? 'sandboxed' : undefined;
  }

  /** True when an earlier lifecycle of this task already ran. */
  hasHistory(evidence: LegacyTaskEvidence): boolean {
    const task = evidence.task;
    if (evidence.recoverExistingWorkspace || evidence.containerPersistenceKey || evidence.priorAssistantTurn) return true;
    if ((evidence.jobRestartResumeCount ?? 0) > 0) return true;
    if (!task) return false;
    if (task.status === 'parked' || task.lastState != null) return true;
    if (evidence.createdRunning) return false;
    return task.startedAt !== undefined || task.status === 'running';
  }
}
