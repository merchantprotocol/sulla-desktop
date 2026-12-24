// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BranchWriterLeases, StoredLease } from './BranchWriterLeases';
import type { SharedPackageStore } from './SharedPackageStore';
import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { KeyedSerialQueue, type WorkspaceResetGate } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type {
  AttachedWorktree, DetachReport, SharedWorkspace, WorkspaceMirrorSource, WorktreeLocalState,
} from './SharedWorkspaceTypes';

export interface WorkspaceDescriber {
  describe(repo: string): SharedWorkspace;
}

export interface AttachOptions {
  /** Base for a branch that exists neither locally nor on origin. Default: origin's default branch. */
  base?:   string;
  /** Cone sparse-checkout paths for a new worktree; keeps a large repo's per-agent tree small (W3). */
  sparse?: string[];
}

export interface BranchWorktreeManagerDependencies {
  shell:    WorkspaceContainerShell;
  leases:   BranchWriterLeases;
  store:    SharedPackageStore;
  mirror:   WorkspaceMirrorSource;
  gate:     WorkspaceResetGate;
  describe: WorkspaceDescriber;
  gitLockWaitSeconds?: number;
  gitTimeoutMs?:       number;
}

/** Index/HEAD locks younger than this may belong to a reader's `git status`; never removed. */
const STALE_GIT_LOCK_MINUTES = 1;

/**
 * Each branch an agent works on is a git worktree inside the shared
 * workspace: shared object store, shared node_modules (symlinks into the main
 * checkout's install), one writer per branch (BranchWriterLeases), any number
 * of readers. Git commands that change the shared repo's worktree list run
 * under the repo's guest git.lock.
 */
export class BranchWorktreeManager {
  private readonly queue = new KeyedSerialQueue();
  private readonly gitLockWaitSeconds: number;
  private readonly gitTimeoutMs: number;

  constructor(private readonly deps: BranchWorktreeManagerDependencies) {
    this.gitLockWaitSeconds = deps.gitLockWaitSeconds ?? 120;
    this.gitTimeoutMs = deps.gitTimeoutMs ?? 5 * 60_000;
  }

  /** Writer attach. Throws BranchWriterBusyError when another live job writes this branch. */
  async attach(workspace: SharedWorkspace, branch: string, agentJobId: string, options: AttachOptions = {}): Promise<AttachedWorktree> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    SharedWorkspaceLayout.assertBranch(branch);
    if (options.base) SharedWorkspaceLayout.assertBranch(options.base);
    await this.deps.gate.whenOpen(layout.repo);
    return this.queue.run(`${ layout.repo }\n${ branch }`, async() => {
      const acquired = await this.deps.leases.acquire(layout, branch, agentJobId);
      try {
        await this.refreshMirror(layout);
        const path = await this.addWorktree(layout, workspace, branch, options, acquired.tookOver);
        await this.deps.store.linkSharedModules(workspace, path);
        return { workspace, branch, path, readOnly: false };
      } catch (error) {
        if (acquired.created) await this.deps.leases.release(layout, branch, agentJobId).catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * Reader attach for managers (W5): the writer's own worktree when one
   * exists (so tests see the worker's uncommitted state, no push needed),
   * otherwise a detached worktree at the pushed branch. Takes no lease.
   * Readers must not write; run their commands through SharedPackageStore.runShared.
   */
  async attachReadOnly(workspace: SharedWorkspace, branch: string): Promise<AttachedWorktree> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    SharedWorkspaceLayout.assertBranch(branch);
    await this.deps.gate.whenOpen(layout.repo);
    if (await this.isWorktreeOn(workspace, layout.worktreePath(branch), branch)) {
      return { workspace, branch, path: layout.worktreePath(branch), readOnly: true };
    }
    await this.refreshMirror(layout);
    const path = layout.readOnlyWorktreePath(branch);
    await this.deps.shell.script(workspace.containerName, 'sulla-ws-attach-ro', [
      'set -eu',
      'main="$1"; wt="$2"; branch="$3"',
      'git -C "$main" fetch --quiet mirror || true',
      'git -C "$main" show-ref --verify --quiet "refs/remotes/origin/$branch" || { echo "Branch $branch is not on origin" >&2; exit 3; }',
      'if git -C "$wt" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
      '  git -C "$wt" checkout --quiet --force --detach "origin/$branch"',
      'else',
      // A crash during `worktree add` leaves its registration locked ("initializing"); unlock so prune drops it.
      '  rm -rf -- "$wt"; git -C "$main" worktree unlock "$wt" 2>/dev/null || true; git -C "$main" worktree prune',
      '  mkdir -p "$(dirname "$wt")"',
      '  git -C "$main" worktree add --quiet --detach "$wt" "origin/$branch"',
      'fi',
    ].join('\n'), [workspace.checkoutPath, path, branch], this.gitOptions(layout));
    await this.deps.store.linkSharedModules(workspace, path);
    return { workspace, branch, path, readOnly: true };
  }

  /**
   * Ends a job's writer leases in every shared workspace. A clean, pushed
   * worktree is removed (`worktree remove --force` + `prune`); one with
   * unpushed commits or uncommitted changes is kept and reported unless
   * `force`. The branch ref is never deleted, so even a forced detach keeps
   * committed work reachable. The lease is released either way: the job is
   * over, and the next writer resumes the kept worktree.
   */
  async detach(jobId: string, options: { force?: boolean } = {}): Promise<DetachReport[]> {
    const leases = (await this.deps.leases.list()).filter(lease => lease.jobId === jobId);
    const reports: DetachReport[] = [];
    for (const lease of leases) reports.push(await this.detachLease(lease, !!options.force));
    return reports;
  }

  /**
   * WorkspaceReset only: recreate a branch worktree from origin after a
   * rebuild, keeping whatever lease the branch had. Returns false when the
   * branch was never pushed (its rescued bundle is all that remains).
   */
  async restore(workspace: SharedWorkspace, branch: string): Promise<boolean> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    SharedWorkspaceLayout.assertBranch(branch);
    const onOrigin = await this.deps.shell.script(workspace.containerName, 'sulla-ws-on-origin',
      'git -C "$1" show-ref --verify --quiet "refs/remotes/origin/$2" && echo yes || echo no', [workspace.checkoutPath, branch]);
    if (onOrigin.trim() !== 'yes') return false;
    const path = await this.addWorktree(layout, workspace, branch, {}, false);
    await this.deps.store.linkSharedModules(workspace, path);
    return true;
  }

  /** What a worktree holds that origin does not (after a mirror refresh). */
  async localState(workspace: SharedWorkspace, branch: string, path: string): Promise<WorktreeLocalState> {
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-local-state', [
      'wt="$1"',
      'git -C "$wt" rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "0 clean"; exit 0; }',
      'git -C "$wt" fetch --quiet mirror 2>/dev/null || true',
      'n=$(git -C "$wt" rev-list --count HEAD --not --remotes=origin 2>/dev/null || echo 0)',
      'if [ -n "$(git -C "$wt" status --porcelain 2>/dev/null | head -1)" ]; then d=dirty; else d=clean; fi',
      'echo "$n $d"',
    ].join('\n'), [path], { timeoutMs: this.gitTimeoutMs });
    const [count, dirty] = output.trim().split(/\s+/);
    return { branch, path, unpushedCommits: Number(count) || 0, dirty: dirty === 'dirty' };
  }

  /** Worktrees currently registered in the main checkout, with their branches (detached readers excluded). */
  async listWorktrees(workspace: SharedWorkspace): Promise<{ path: string; branch: string }[]> {
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-worktree-list',
      'git -C "$1" worktree list --porcelain', [workspace.checkoutPath]);
    const found: { path: string; branch: string }[] = [];
    let path = '';
    for (const line of output.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length);
      else if (line.startsWith('branch refs/heads/') && path !== workspace.checkoutPath) {
        found.push({ path, branch: line.slice('branch refs/heads/'.length) });
      }
    }
    return found;
  }

  private async detachLease(lease: StoredLease, force: boolean): Promise<DetachReport> {
    const layout = SharedWorkspaceLayout.forRepo(lease.repo);
    const workspace = this.deps.describe.describe(lease.repo);
    const path = layout.worktreePath(lease.branch);
    return this.queue.run(`${ layout.repo }\n${ lease.branch }`, async() => {
      await this.refreshMirror(layout).catch(() => undefined);
      const localState = await this.localState(workspace, lease.branch, path);
      const keep = !force && (localState.unpushedCommits > 0 || localState.dirty);
      if (!keep) {
        await this.deps.shell.script(workspace.containerName, 'sulla-ws-detach', [
          'main="$1"; wt="$2"',
          'git -C "$main" worktree remove --force "$wt" 2>/dev/null || rm -rf -- "$wt"',
          'git -C "$main" worktree prune',
        ].join('\n'), [workspace.checkoutPath, path], this.gitOptions(layout));
      }
      await this.deps.leases.release(layout, lease.branch, lease.jobId);
      return { jobId: lease.jobId, branch: lease.branch, path, removed: !keep, localState };
    });
  }

  private async isWorktreeOn(workspace: SharedWorkspace, path: string, branch: string): Promise<boolean> {
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-worktree-on',
      '[ "$(git -C "$1" symbolic-ref --short -q HEAD 2>/dev/null)" = "$2" ] && echo yes || echo no', [path, branch]);
    return output.trim() === 'yes';
  }

  /** Token-free freshness: the VM mirror fetches from GitHub; worktrees fetch from the mirror. */
  private async refreshMirror(layout: SharedWorkspaceLayout): Promise<void> {
    await this.deps.mirror.ensure(layout.owner, layout.name);
  }

  /**
   * Creates (or resumes) the branch worktree. `cleanLocks` is true only once
   * this job holds the writer lease, i.e. no live writer exists: then an
   * `index.lock`/`HEAD.lock` older than a minute is debris from a writer
   * killed mid-commit and is removed. A worktree directory git no longer
   * recognises (crash during `worktree add`) holds no commits and is rebuilt.
   */
  private async addWorktree(layout: SharedWorkspaceLayout, workspace: SharedWorkspace, branch: string,
    options: AttachOptions, cleanLocks: boolean): Promise<string> {
    const path = layout.worktreePath(branch);
    for (const sparsePath of options.sparse ?? []) {
      if (!/^[A-Za-z0-9._/-]+$/.test(sparsePath) || sparsePath.split('/').includes('..')) throw new Error(`Invalid sparse path: ${ sparsePath }`);
    }
    await this.deps.shell.script(workspace.containerName, 'sulla-ws-attach', [
      'set -eu',
      'main="$1"; wt="$2"; branch="$3"; base="$4"; clean="$5"; shift 5',
      'git -C "$main" fetch --quiet mirror || true',
      'if [ -e "$wt" ]; then',
      '  if git -C "$wt" rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
      '    head=$(git -C "$wt" symbolic-ref --short -q HEAD || true)',
      '    [ "$head" = "$branch" ] || { echo "Worktree $wt is on ${head:-a detached HEAD}, not $branch" >&2; exit 4; }',
      `    if [ "$clean" = yes ]; then gd=$(git -C "$wt" rev-parse --absolute-git-dir); find "$gd" -maxdepth 1 \\( -name index.lock -o -name HEAD.lock \\) -mmin +${ STALE_GIT_LOCK_MINUTES } -exec rm -f -- {} +; fi`,
      '    exit 0',
      '  fi',
      '  rm -rf -- "$wt"',
      // A crash during `worktree add` leaves its registration locked ("initializing"); unlock so prune drops it.
      '  git -C "$main" worktree unlock "$wt" 2>/dev/null || true',
      'fi',
      'git -C "$main" worktree prune',
      'mkdir -p "$(dirname "$wt")"',
      'checkout=""; [ "$#" -gt 0 ] && checkout="--no-checkout"',
      'if git -C "$main" show-ref --verify --quiet "refs/heads/$branch"; then',
      '  git -C "$main" worktree add --quiet $checkout "$wt" "$branch"',
      'elif git -C "$main" show-ref --verify --quiet "refs/remotes/origin/$branch"; then',
      '  git -C "$main" worktree add --quiet $checkout --track -b "$branch" "$wt" "origin/$branch"',
      'else',
      '  if [ -z "$base" ]; then start=$(git -C "$main" symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main); else start="origin/$base"; fi',
      '  git -C "$main" worktree add --quiet $checkout --no-track -b "$branch" "$wt" "$start"',
      'fi',
      'if [ "$#" -gt 0 ]; then git -C "$wt" sparse-checkout set --cone "$@"; git -C "$wt" read-tree -mu HEAD; fi',
    ].join('\n'), [workspace.checkoutPath, path, branch, options.base ?? '', cleanLocks ? 'yes' : 'no', ...(options.sparse ?? [])],
    this.gitOptions(layout));
    return path;
  }

  private gitOptions(layout: SharedWorkspaceLayout) {
    return {
      timeoutMs: this.gitTimeoutMs,
      lock:      { path: layout.gitLock, mode: 'exclusive' as const, waitSeconds: this.gitLockWaitSeconds },
    };
  }
}
