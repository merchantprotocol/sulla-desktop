// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkspaceNeedDecision } from './WorkspaceNeedPolicy';

export interface SharedWorkspaceHolderTarget { jobId: string; taskIndex: number }

/** Reads the writer lease a shared decision's branch holds right now (`undefined`: none). */
export interface SharedWorkspaceLeaseHolderSource {
  leaseHolder(decision: Extract<WorkspaceNeedDecision, { mode: 'shared' }>, target: SharedWorkspaceHolderTarget): Promise<string | undefined>;
}

/**
 * The app's writer leases through the one SharedWorkspaceServicesFactory.
 * Loaded lazily: only a task whose stored decision is `shared` ever reads it.
 */
export class FactorySharedWorkspaceLeaseHolderSource implements SharedWorkspaceLeaseHolderSource {
  async leaseHolder(decision: Extract<WorkspaceNeedDecision, { mode: 'shared' }>, target: SharedWorkspaceHolderTarget): Promise<string | undefined> {
    const [{ sharedWorkspaceServicesFactory }, { SharedWorkspaceLaunch }, { SharedWorkspaceLayout }] = await Promise.all([
      import('./SharedWorkspaceServicesFactory'), import('./SharedWorkspaceLaunch'), import('./SharedWorkspaceLayout'),
    ]);
    const layout = SharedWorkspaceLayout.forRepo(decision.repo);
    const branch = SharedWorkspaceLaunch.branchFor(decision, target.jobId, target.taskIndex);
    return (await sharedWorkspaceServicesFactory.services().leases.holder(layout, branch))?.jobId;
  }
}

/**
 * Durable evidence that a task's earlier lifecycle ran shared even though its
 * `workspaceMode: 'shared'` pin was never stored (the pin write failed): the
 * writer lease on its decided branch is still held by its session holder id
 * (`jobId#taskIndex`, SharedWorkspaceSession.holderId). LegacyTaskWorkspaceMode
 * then resolves it `shared` instead of stranding that worktree behind a
 * sandboxed wake. Never throws: any read failure is "no evidence", which
 * keeps today's sandboxed default.
 */
export class SharedWorkspaceHolderEvidence {
  constructor(private readonly source: SharedWorkspaceLeaseHolderSource = new FactorySharedWorkspaceLeaseHolderSource()) {}

  /** True only when `decision` is shared and its branch's writer lease is held by this task's session. */
  async holdsLease(decision: WorkspaceNeedDecision | undefined, target: SharedWorkspaceHolderTarget): Promise<boolean> {
    if (decision?.mode !== 'shared' || !decision.repo) return false;
    try {
      return (await this.source.leaseHolder(decision, target)) === `${ target.jobId }#${ target.taskIndex }`;
    } catch {
      return false;
    }
  }
}
