// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BranchWorktreeManager } from './BranchWorktreeManager';
import type { BranchWriterLeases } from './BranchWriterLeases';
import { WorkspaceResetImageUnavailableError } from './SharedWorkspaceErrors';
import { SHARED_WORKSPACES_ROOT, SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { WORKTREE_GIT_SECURITY } from './SharedWorkspaceSession';
import type { SharedWorkspaceRegistry } from './SharedWorkspaceRegistry';
import type { WorkspaceResetGate } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { WorktreeLocalState } from './SharedWorkspaceTypes';

export interface RescuedBranch extends WorktreeLocalState {
  /**
   * `worktree`: a checked-out branch (bundle + patch + untracked files).
   * `branch`: a local branch with no worktree whose commits origin lacks.
   * `stash`: a stash entry (`branch` is `stash@{n}`; in the bundle as `refs/sulla-rescue/stash-<n>`).
   */
  kind:           'worktree' | 'branch' | 'stash';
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
  /** How long the reset waits for ensure.lock/git.lock held by another Sulla process. */
  lockWaitSeconds?: number;
}

/**
 * "Reset workspace": dump a repo's container, checkout and worktrees, and
 * rebuild from GitHub (the VM mirror) and the shared package store (kept).
 *
 * Attached agents are tolerated: the gate is a reader/writer gate, so the
 * reset first stops new ensures/attaches/installs and then waits for the
 * running ones to finish. Already-attached sessions are then frozen
 * (SIGSTOP, under ensure.lock + git.lock) so the rescue snapshot taken next
 * is final; the container removal and wipe run under the
 * repo's ensure.lock and git.lock (against other Sulla processes). Leases are
 * kept, and worktree paths are derived from the branch, so a live agent
 * finds its branch at the same path afterwards. Every branch on origin comes
 * back (W4). Local-only work (worktrees that are unpushed, dirty or not
 * inspectable, local branches origin lacks, stashes) is bundled into the
 * state dir's rescue folder first and reported; if the old workspace cannot
 * even be inspected, the whole directory is moved aside rather than deleted.
 * Before any of that, the agent image is resolved through the registry's
 * image provider; if it is unavailable the reset aborts untouched with
 * WorkspaceResetImageUnavailableError.
 */
export class WorkspaceReset {
  private readonly now: () => number;
  private readonly lockWaitSeconds: number;

  constructor(private readonly deps: WorkspaceResetDependencies) {
    this.now = deps.now ?? Date.now;
    this.lockWaitSeconds = deps.lockWaitSeconds ?? 5 * 60;
  }

  async reset(repo: string): Promise<WorkspaceResetReport> {
    const started = this.now();
    const layout = SharedWorkspaceLayout.forRepo(repo);
    const open = await this.deps.gate.close(layout.repo);
    try {
      await this.requireImage(layout);
      const workspace = this.deps.registry.describe(layout.repo);
      const attachedJobs = [...new Set((await this.deps.leases.list(layout)).map(lease => lease.jobId))];
      const stamp = String(started);
      let branches: { path: string; branch: string }[] = [];
      const rescued: RescuedBranch[] = [];
      let preservedRoot: string | undefined;
      let frozen = false;
      try {
        // Freeze first, rescue second: attached sessions keep running inside
        // the container, so anything they commit or edit after a snapshot
        // would be lost by the wipe. Once frozen, the snapshot is final.
        await this.freezeSessions(layout);
        frozen = true;
        branches = await this.deps.worktrees.listWorktrees(workspace);
        for (const entry of branches) {
          const state = await this.deps.worktrees.localState(workspace, entry.branch, entry.path);
          if (this.deps.worktrees.holdsLocalWork(state)) rescued.push(await this.rescue(layout, state, stamp));
        }
        rescued.push(...await this.rescueRefs(layout, workspace.checkoutPath, branches.map(entry => entry.branch), stamp));
      } catch {
        // Container gone or checkout broken: keep everything by moving it aside.
        preservedRoot = await this.preserveRoot(layout, stamp);
        branches = (await this.deps.leases.list(layout)).map(lease => ({ branch: lease.branch, path: layout.worktreePath(lease.branch) }));
      }

      if (!preservedRoot) {
        try {
          await this.removeAndWipe(layout);
        } catch (error) {
          // The container may still be there: let its sessions run again.
          if (frozen) await this.thawSessions(layout);
          throw error;
        }
      }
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

  /**
   * Pre-check, before rescue, removal or wipe: the rebuild must be able to
   * create a container, so the image is resolved through the registry's own
   * provider first. On failure the reset aborts with
   * WorkspaceResetImageUnavailableError; the caller's `finally` reopens the
   * gate and nothing was bundled, moved, removed or wiped. Rescue is skipped
   * on purpose: it only matters when something is about to be deleted.
   */
  private async requireImage(layout: SharedWorkspaceLayout): Promise<void> {
    try {
      await this.deps.registry.resolveImage();
    } catch (error) {
      throw new WorkspaceResetImageUnavailableError(layout.repo, error);
    }
  }

  private async rescue(layout: SharedWorkspaceLayout, state: WorktreeLocalState, stamp: string): Promise<RescuedBranch> {
    const base = `${ layout.rescueDir }/${ stamp }/${ layout.branchSlug(state.branch) }`;
    const output = await this.deps.shell.script(layout.containerName, 'sulla-ws-rescue', [
      'set -eu',
      'wt="$1"; branch="$2"; base="$3"; main="$4"',
      WORKTREE_GIT_SECURITY,
      'resolve_admin || exit 73',
      'tmp=$(mktemp -d /tmp/sulla-ws-rescue.XXXXXXXX)',
      "trap 'rm -rf -- \"$tmp\"' EXIT",
      'chmod 0700 "$tmp"',
      'mkdir -p "$(dirname "$base")"',
      'if unpushed=$(git_worktree rev-list -1 HEAD --not --remotes=origin); then :; else echo "Could not inspect unpushed commits for $wt" >&2; exit 73; fi',
      'if [ -n "$unpushed" ]; then',
      '  git_worktree bundle create --quiet - HEAD "refs/heads/$branch" --not --remotes=origin > "$tmp/bundle"',
      '  install -m 0600 -o 0 -g 0 "$tmp/bundle" "$base.bundle"; echo bundle',
      'fi',
      'if git_worktree diff --quiet --no-ext-diff --no-textconv HEAD; then diff_status=0; else diff_status=$?; fi',
      '[ "$diff_status" -le 1 ] || { echo "Could not inspect tracked changes for $wt" >&2; exit 73; }',
      'if [ "$diff_status" -eq 1 ]; then git_worktree diff --no-ext-diff --no-textconv HEAD --binary > "$tmp/patch"; install -m 0600 -o 0 -g 0 "$tmp/patch" "$base.patch"; echo patch; fi',
      'git_worktree ls-files -z --others --exclude-standard > "$tmp/untracked.list" || { echo "Could not inspect untracked files for $wt" >&2; exit 73; }',
      'if [ -s "$tmp/untracked.list" ]; then',
      '  setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin tar -C "$wt" --null -T - -czf - < "$tmp/untracked.list" > "$tmp/untracked.tgz"',
      '  install -m 0600 -o 0 -g 0 "$tmp/untracked.tgz" "$base-untracked.tgz"; echo untracked',
      'fi',
    ].join('\n'), [state.path, state.branch, base, layout.checkoutPath], { timeoutMs: 10 * 60_000, asRoot: true });
    const made = new Set(output.split('\n').map(line => line.trim()));
    return {
      ...state,
      bundlePath:    made.has('bundle') ? `${ base }.bundle` : undefined,
      patchPath:     made.has('patch') ? `${ base }.patch` : undefined,
      untrackedPath: made.has('untracked') ? `${ base }-untracked.tgz` : undefined,
      restored:      false,
      kind:          'worktree',
    };
  }

  /**
   * Bundles, from the main checkout, every local branch not checked out in a
   * worktree (those are rescued per worktree) whose commits origin lacks,
   * plus every stash entry, into one `refs.bundle`. Throws when git cannot
   * read the repo, which sends the reset down the move-aside path.
   */
  private async rescueRefs(layout: SharedWorkspaceLayout, checkoutPath: string, worktreeBranches: string[], stamp: string): Promise<RescuedBranch[]> {
    const bundlePath = `${ layout.rescueDir }/${ stamp }/refs.bundle`;
    const output = await this.deps.shell.script(layout.containerName, 'sulla-ws-rescue-refs', [
      'set -eu',
      'main="$1"; bundle="$2"; shift 2',
      'skip=" $* "; refs=""',
      'for r in $(git -C "$main" for-each-ref --format="%(refname)" refs/heads); do',
      '  b=${r#refs/heads/}',
      '  case "$skip" in *" $b "*) continue;; esac',
      '  n=$(git -C "$main" rev-list --count "$r" --not --remotes=origin)',
      '  [ "$n" -gt 0 ] || continue',
      '  echo "branch $n $b"; refs="$refs $r"',
      'done',
      'if git -C "$main" rev-parse -q --verify refs/stash >/dev/null; then',
      '  i=0',
      '  for c in $(git -C "$main" reflog show --format=%H refs/stash); do',
      '    git -C "$main" update-ref "refs/sulla-rescue/stash-$i" "$c"',
      '    echo "stash 1 stash@{$i}"; refs="$refs refs/sulla-rescue/stash-$i"; i=$((i + 1))',
      '  done',
      'fi',
      'if [ -n "$refs" ]; then',
      '  mkdir -p "$(dirname "$bundle")"',
      '  git -C "$main" bundle create --quiet "$bundle" $refs --not --remotes=origin',
      '  echo bundle',
      'fi',
      'for r in $(git -C "$main" for-each-ref --format="%(refname)" refs/sulla-rescue); do git -C "$main" update-ref -d "$r"; done',
    ].join('\n'), [checkoutPath, bundlePath, ...worktreeBranches], {
      timeoutMs: 10 * 60_000,
      lock:      { path: layout.gitLock, mode: 'exclusive', waitSeconds: this.lockWaitSeconds },
    });
    const lines = output.split('\n').map(line => line.trim());
    if (!lines.includes('bundle')) return [];
    return lines.flatMap(line => {
      const match = /^(branch|stash) (\d+) (.+)$/.exec(line);
      if (!match) return [];
      return [{
        kind: match[1] as 'branch' | 'stash', branch: match[3], path: checkoutPath,
        unpushedCommits: Number(match[2]), dirty: false, condition: 'inspected' as const,
        bundlePath, restored: false,
      }];
    });
  }

  /**
   * Stops (SIGSTOP) every process in the workspace container except its init
   * (pid 1), so attached sessions cannot commit, edit or stash between the
   * rescue snapshot and the wipe. Runs as container root under ensure.lock +
   * git.lock, so no other Sulla process is mid-create, mid-clone or mid
   * worktree add when the sessions freeze. Rescue scripts started afterwards
   * are new processes and run normally; the frozen ones die with the
   * container in `removeAndWipe`. Throws when the container is not running,
   * which sends the reset down the move-aside path.
   */
  private async freezeSessions(layout: SharedWorkspaceLayout): Promise<void> {
    await this.signalSessions(layout, 'sulla-ws-reset-freeze', 'STOP');
  }

  /** Best effort: resumes frozen sessions when the wipe failed and the container may still be serving. */
  private async thawSessions(layout: SharedWorkspaceLayout): Promise<void> {
    await this.signalSessions(layout, 'sulla-ws-reset-thaw', 'CONT').catch(() => undefined);
  }

  private async signalSessions(layout: SharedWorkspaceLayout, label: string, signal: 'STOP' | 'CONT'): Promise<void> {
    await this.deps.shell.guestScript(label, [
      'set -eu',
      // `kill -<sig> -1` signals every process but pid 1 and the shell itself.
      // A container with no other process makes kill fail; a missing container still fails docker exec.
      'docker exec --user 0:0 "$1" sh -c \'kill -"$1" -1 2>/dev/null || true\' sulla-ws-signal "$2"',
    ].join('\n'), [layout.containerName, signal], {
      timeoutMs: 60_000 + this.lockWaitSeconds * 1000,
      lock:      this.resetLocks(layout),
    });
  }

  /**
   * Removes the container and deletes only the rebuildable parts, under the
   * repo's ensure.lock and git.lock so no other Sulla process creates,
   * clones or adds a worktree mid-wipe. `.sulla` (leases, rescue, git HOME) survives.
   */
  private async removeAndWipe(layout: SharedWorkspaceLayout): Promise<void> {
    await this.deps.shell.guestScript('sulla-ws-reset-wipe', [
      'set -eu',
      'root="$1"',
      'case "$root" in "$2"/*) ;; *) exit 73;; esac',
      'docker rm --force "$4" >/dev/null 2>&1 || true',
      'sudo rm -rf -- "$root/main" "$root/main.tmp" "$root/wt" "$root/wt-ro" "$3"',
    ].join('\n'), [layout.root, SHARED_WORKSPACES_ROOT, layout.installMarker, layout.containerName], {
      timeoutMs: 10 * 60_000 + this.lockWaitSeconds * 1000,
      lock:      this.resetLocks(layout),
    });
  }

  private resetLocks(layout: SharedWorkspaceLayout) {
    return [layout.ensureLock, layout.gitLock].map(path => ({ path, mode: 'exclusive' as const, waitSeconds: this.lockWaitSeconds }));
  }

  /** Moves main/wt/wt-ro intact (commits included) into the rescue folder and removes the container, under ensure.lock + git.lock. */
  private async preserveRoot(layout: SharedWorkspaceLayout, stamp: string): Promise<string> {
    const target = `${ layout.rescueDir }/${ stamp }/workspace`;
    await this.deps.shell.guestScript('sulla-ws-reset-preserve', [
      'set -eu',
      'root="$1"; target="$2"',
      'sudo mkdir -p "$target"',
      'for d in main wt wt-ro; do if [ -e "$root/$d" ]; then sudo mv -- "$root/$d" "$target/$d"; fi; done',
      'sudo rm -rf -- "$root/main.tmp" "$3"',
      'docker rm --force "$4" >/dev/null 2>&1 || true',
    ].join('\n'), [layout.root, target, layout.installMarker, layout.containerName], {
      timeoutMs: 2 * 60_000 + this.lockWaitSeconds * 1000,
      lock:      this.resetLocks(layout),
    });
    return target;
  }
}
