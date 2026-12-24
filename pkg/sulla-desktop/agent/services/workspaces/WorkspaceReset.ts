// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BranchWorktreeManager } from './BranchWorktreeManager';
import type { BranchWriterLeases } from './BranchWriterLeases';
import { SHARED_WORKSPACES_ROOT, SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { SharedWorkspaceRegistry } from './SharedWorkspaceRegistry';
import type { WorkspaceResetGate } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { WorktreeLocalState } from './SharedWorkspaceTypes';

export interface RescuedBranch extends WorktreeLocalState {
  /** `git bundle` of the commits origin does not have (fetch or clone from it). */
  bundlePath?:    string;
  /** `git diff HEAD --binary` of uncommitted tracked changes. */
  patchPath?:     string;
  /** Untracked, non-ignored files. */
  untrackedPath?: string;
  /** True when the branch came back from origin (its pushed part is in the new worktree). */
  restored:       boolean;
}

export interface WorkspaceResetReport {
  repo:       string;
  restored:   string[];
  /** Branches with local-only work. Nothing listed here was silently lost. */
  rescued:    RescuedBranch[];
  /** Jobs that held a writer lease during the reset; their leases are kept. */
  attachedJobs: string[];
  /** Set when the old workspace could not be inspected and its whole directory was moved aside instead. */
  preservedRoot?: string;
  durationMs: number;
}

export interface WorkspaceResetDependencies {
  shell:     WorkspaceContainerShell;
  registry:  SharedWorkspaceRegistry;
  worktrees: BranchWorktreeManager;
  leases:    BranchWriterLeases;
  gate:      WorkspaceResetGate;
  now?:      () => number;
}

/**
 * "Reset workspace": dump a repo's container, checkout and worktrees, and
 * rebuild from GitHub (the VM mirror) and the shared package store (kept).
 *
 * Attached agents are tolerated: the gate makes new ensures/attaches wait,
 * leases are kept, and worktree paths are derived from the branch, so a live
 * agent finds its branch at the same path afterwards. Every branch on origin
 * comes back (W4). Local-only work is bundled into the state dir's rescue
 * folder first and reported; if the old workspace cannot even be inspected,
 * the whole directory is moved aside rather than deleted.
 */
export class WorkspaceReset {
  private readonly now: () => number;

  constructor(private readonly deps: WorkspaceResetDependencies) {
    this.now = deps.now ?? Date.now;
  }

  async reset(repo: string): Promise<WorkspaceResetReport> {
    const started = this.now();
    const layout = SharedWorkspaceLayout.forRepo(repo);
    const open = this.deps.gate.close(layout.repo);
    try {
      const workspace = this.deps.registry.describe(layout.repo);
      const attachedJobs = [...new Set((await this.deps.leases.list(layout)).map(lease => lease.jobId))];
      const stamp = String(started);
      let branches: { path: string; branch: string }[] = [];
      const rescued: RescuedBranch[] = [];
      let preservedRoot: string | undefined;
      try {
        branches = await this.deps.worktrees.listWorktrees(workspace);
        for (const entry of branches) {
          const state = await this.deps.worktrees.localState(workspace, entry.branch, entry.path);
          if (state.unpushedCommits > 0 || state.dirty) rescued.push(await this.rescue(layout, state, stamp));
        }
      } catch {
        // Container gone or checkout broken: keep everything by moving it aside.
        preservedRoot = await this.preserveRoot(layout, stamp);
        branches = (await this.deps.leases.list(layout)).map(lease => ({ branch: lease.branch, path: layout.worktreePath(lease.branch) }));
      }

      await this.deps.shell.guestScript('sulla-ws-reset-remove', 'docker rm --force "$1" >/dev/null 2>&1 || true', [layout.containerName]);
      if (!preservedRoot) await this.wipe(layout);
      this.deps.registry.invalidate(layout.repo);
      const rebuilt = await this.deps.registry.ensureDuringReset(layout.repo);

      const restored: string[] = [];
      for (const { branch } of branches) {
        const back = await this.deps.worktrees.restore(rebuilt, branch);
        if (back) restored.push(branch);
        const entry = rescued.find(item => item.branch === branch);
        if (entry) entry.restored = back;
      }
      return { repo: layout.repo, restored, rescued, attachedJobs, preservedRoot, durationMs: this.now() - started };
    } finally {
      open();
    }
  }

  private async rescue(layout: SharedWorkspaceLayout, state: WorktreeLocalState, stamp: string): Promise<RescuedBranch> {
    const base = `${ layout.rescueDir }/${ stamp }/${ layout.branchSlug(state.branch) }`;
    const output = await this.deps.shell.script(layout.containerName, 'sulla-ws-rescue', [
      'set -eu',
      'wt="$1"; branch="$2"; base="$3"',
      'mkdir -p "$(dirname "$base")"',
      'if [ -n "$(git -C "$wt" rev-list -1 HEAD --not --remotes=origin)" ]; then',
      '  git -C "$wt" bundle create --quiet "$base.bundle" HEAD "refs/heads/$branch" --not --remotes=origin && echo bundle',
      'fi',
      'if ! git -C "$wt" diff --quiet HEAD; then git -C "$wt" diff HEAD --binary > "$base.patch"; echo patch; fi',
      'if [ -n "$(git -C "$wt" ls-files --others --exclude-standard | head -1)" ]; then',
      '  (cd "$wt" && git ls-files -z --others --exclude-standard | tar --null -T - -czf "$base-untracked.tgz") && echo untracked',
      'fi',
    ].join('\n'), [state.path, state.branch, base], { timeoutMs: 10 * 60_000 });
    const made = new Set(output.split('\n').map(line => line.trim()));
    return {
      ...state,
      bundlePath:    made.has('bundle') ? `${ base }.bundle` : undefined,
      patchPath:     made.has('patch') ? `${ base }.patch` : undefined,
      untrackedPath: made.has('untracked') ? `${ base }-untracked.tgz` : undefined,
      restored:      false,
    };
  }

  /** Deletes only the rebuildable parts. `.sulla` (leases, rescue, git HOME) survives. */
  private async wipe(layout: SharedWorkspaceLayout): Promise<void> {
    await this.deps.shell.guestScript('sulla-ws-reset-wipe', [
      'set -eu',
      'root="$1"',
      'case "$root" in "$2"/*) ;; *) exit 73;; esac',
      'sudo rm -rf -- "$root/main" "$root/main.tmp" "$root/wt" "$root/wt-ro" "$3"',
    ].join('\n'), [layout.root, SHARED_WORKSPACES_ROOT, layout.installMarker],
    { timeoutMs: 10 * 60_000 });
  }

  /** Moves main/wt/wt-ro intact (commits included) into the rescue folder; instant on the same disk. */
  private async preserveRoot(layout: SharedWorkspaceLayout, stamp: string): Promise<string> {
    const target = `${ layout.rescueDir }/${ stamp }/workspace`;
    await this.deps.shell.guestScript('sulla-ws-reset-preserve', [
      'set -eu',
      'root="$1"; target="$2"',
      'sudo mkdir -p "$target"',
      'for d in main wt wt-ro; do if [ -e "$root/$d" ]; then sudo mv -- "$root/$d" "$target/$d"; fi; done',
      'sudo rm -rf -- "$root/main.tmp" "$3"',
    ].join('\n'), [layout.root, target, layout.installMarker]);
    return target;
  }
}
