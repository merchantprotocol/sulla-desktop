// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BranchWorktreeManager } from './BranchWorktreeManager';
import type { SharedWorkspaceSession, SharedWorkspaceSessionDirectories } from './SharedWorkspaceSession';
import type { DetachReport } from './SharedWorkspaceTypes';

/**
 * `keep`: the agent comes back to this branch (parked, idle, provider switch,
 * container loss, a failed resume): keep the worktree, the writer lease and
 * the session home. `detach`: the agent is done with it: release the lease
 * and remove the worktree when it is clean and pushed (see
 * BranchWorktreeManager.detach), and remove the session home and tmp.
 */
export type WorkspaceDetachAction = 'keep' | 'detach';

export interface WorkspaceDetachContext {
  /** The run was resuming an existing workspace (`AgentContainerLifecycleRun.recoverExistingWorkspace`). */
  recoverExistingWorkspace?: boolean;
  /**
   * The runtime is draining (app quit) or the run was interrupted
   * (`metadata.runtimeInterrupted`). The task is recovered on the next start,
   * so whatever the close reason says, its lease and session home must stay.
   */
  runtimeDraining?: boolean;
}

/**
 * Classifies a shared-workspace lifecycle close reason (S2 plan §0.3, §4).
 * Parking closes the lifecycle too, so close must not always detach: a parked
 * writer that lost its lease could have its branch taken while it waits.
 * Unknown reasons detach, which is still safe for work (detach keeps any
 * unpushed or dirty worktree) and frees the lease.
 */
export class WorkspaceDetachPolicy {
  static readonly KEEP_REASONS: readonly string[] = Object.freeze([
    'delegated-task-parked',
    'conversation-idle-timeout',
    'provider-or-model-switch',
    'container-disappeared',
    // App quit / runtime shutdown: the task is recovered on the next start.
    'service-dispose',
    'runtime-shutdown-draining',
  ]);

  /**
   * The reason spawn_agent closes with when the runtime is draining or the
   * run was interrupted. It contains "shutdown", so the launcher's
   * ContainerStopReasonPolicy also treats it as a shutdown (no before-stop hook).
   */
  static readonly RUNTIME_DRAINING = 'runtime-shutdown-draining';

  static readonly STARTUP_FAILED = 'lifecycle-startup-failed';

  /** Any app-quit / shutdown reason keeps, matching ContainerStopReasonPolicy's shutdown kind. */
  static readonly SHUTDOWN_PATTERN = /shutdown|quit/i;

  classify(reason: string | null | undefined, context: WorkspaceDetachContext = {}): WorkspaceDetachAction {
    if (context.runtimeDraining === true) return 'keep';
    const normalized = typeof reason === 'string' ? reason.trim() : '';
    if (WorkspaceDetachPolicy.KEEP_REASONS.includes(normalized)) return 'keep';
    if (WorkspaceDetachPolicy.SHUTDOWN_PATTERN.test(normalized)) return 'keep';
    if (normalized === WorkspaceDetachPolicy.STARTUP_FAILED && context.recoverExistingWorkspace === true) return 'keep';
    return 'detach';
  }
}

/** What a session release did; the launcher builds its cleanup receipt from it. */
export interface SharedWorkspaceSessionReleaseReport {
  action:  WorkspaceDetachAction;
  /** One per lease the holder had (empty on `keep`). */
  reports: DetachReport[];
  /** Plain-language receipt line, e.g. `shared workspace o/r: worktree kept: 2 unpushed, dirty`. */
  summary: string;
}

export interface SharedWorkspaceSessionReleaseDependencies {
  policy:      WorkspaceDetachPolicy;
  worktrees:   Pick<BranchWorktreeManager, 'detach'>;
  directories: Pick<SharedWorkspaceSessionDirectories, 'remove'>;
}

/**
 * The workspace half of a shared session's close (S2 plan §4 steps 3-4).
 * The launcher does the per-lifecycle steps first (abort, unregister,
 * revoke, remove the session secret dir, dispose provider files); this
 * never stops or removes the workspace container.
 */
export class SharedWorkspaceSessionRelease {
  constructor(private readonly deps: SharedWorkspaceSessionReleaseDependencies) {}

  async release(session: SharedWorkspaceSession, reason: string | null | undefined, context: WorkspaceDetachContext = {}): Promise<SharedWorkspaceSessionReleaseReport> {
    const action = this.deps.policy.classify(reason, context);
    const repo = session.layout.repo;
    if (action === 'keep') {
      return { action, reports: [], summary: `shared workspace ${ repo }: worktree kept (${ reason ?? 'no reason' }; lease held)` };
    }
    const reports = await this.deps.worktrees.detach(session.holderId);
    // Only after the detach succeeded: a failed detach keeps the home for a retry.
    await this.deps.directories.remove(session);
    return { action, reports, summary: `shared workspace ${ repo }: ${ this.describe(reports) }` };
  }

  private describe(reports: DetachReport[]): string {
    if (reports.length === 0) return 'no worktree held';
    return reports.map(report => {
      if (report.removed) return `worktree ${ report.branch } removed`;
      const state = report.localState;
      if (state.condition === 'missing') return `worktree ${ report.branch } already gone`;
      if (state.condition === 'unknown') return `worktree ${ report.branch } kept: state unknown`;
      const parts = [
        ...(state.unpushedCommits > 0 ? [`${ state.unpushedCommits } unpushed`] : []),
        ...(state.dirty ? ['dirty'] : []),
      ];
      return `worktree ${ report.branch } kept${ parts.length ? `: ${ parts.join(', ') }` : '' }`;
    }).join('; ');
  }
}
