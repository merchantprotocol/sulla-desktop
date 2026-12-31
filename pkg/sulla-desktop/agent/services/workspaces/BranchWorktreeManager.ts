// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BranchWriterLeases, StoredLease } from './BranchWriterLeases';
import { CONTAINER_GIT_CACHE_ROOT } from '../gitCache/GitCachePaths';
import type { SharedPackageStore } from './SharedPackageStore';
import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { KeyedSerialQueue, type WorkspaceResetGate } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { WorkspaceOriginRefresher } from './WorkspaceOriginRefresher';
import type {
  AttachedWorktree, BranchOriginSync, DetachReport, SharedWorkspace, WorktreeLocalState,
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
  shell:     WorkspaceContainerShell;
  leases:    BranchWriterLeases;
  store:     SharedPackageStore;
  /** TTL'd, single-flighted mirror + workspace fetch, run outside git.lock. */
  refresher: WorkspaceOriginRefresher;
  gate:      WorkspaceResetGate;
  describe:  WorkspaceDescriber;
  gitLockWaitSeconds?: number;
  gitTimeoutMs?:       number;
}

/** Index/HEAD locks younger than this may belong to a reader's `git status`; never removed. */
const STALE_GIT_LOCK_MINUTES = 1;

/**
 * Each branch an agent works on is a git worktree inside the shared
 * workspace: shared object store, shared node_modules (symlinks into the main
 * checkout's install), one writer per branch (BranchWriterLeases), any number
 * of readers. Fetches run outside any lock (WorkspaceOriginRefresher); only
 * commands that change the shared repo's worktree list or refs run under the
 * repo's git.lock, taken inside the container.
 */
export class BranchWorktreeManager {
  private readonly queue = new KeyedSerialQueue();
  /** The `sync=` values the worktree script may report; anything else is ignored. */
  private readonly originSyncValues: ReadonlySet<string> = new Set<BranchOriginSync>(['current', 'fast-forwarded', 'ahead', 'diverged', 'behind', 'from-origin', 'new']);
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
    return this.deps.gate.withReader(layout.repo, () => this.queue.run(`${ layout.repo }\n${ branch }`, async() => {
      const acquired = await this.deps.leases.acquire(layout, branch, agentJobId);
      try {
        await this.deps.refresher.refresh(workspace);
        const { path, originSync } = await this.addWorktree(layout, workspace, branch, options, acquired.tookOver);
        const dependencies = await this.deps.store.linkSharedModules(workspace, path);
        return { workspace, branch, path, readOnly: false, dependencies, originSync };
      } catch (error) {
        if (acquired.created) await this.deps.leases.release(layout, branch, agentJobId).catch(() => undefined);
        throw error;
      }
    }));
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
    return this.deps.gate.withReader(layout.repo, async() => {
      if (await this.isWorktreeOn(workspace, layout.worktreePath(branch), branch)) {
        return { workspace, branch, path: layout.worktreePath(branch), readOnly: true };
      }
      await this.deps.refresher.refresh(workspace);
      const path = layout.readOnlyWorktreePath(branch);
      await this.deps.shell.script(workspace.containerName, 'sulla-ws-attach-ro', [
        'set -eu',
        'main="$1"; wt="$2"; branch="$3"',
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
      const dependencies = await this.deps.store.linkSharedModules(workspace, path);
      return { workspace, branch, path, readOnly: true, dependencies };
    });
  }

  /**
   * Ends a reader attach. A detached `wt-ro/` tree (pushed branch, no local
   * work by construction) is removed under git.lock; the writer's own
   * worktree is never touched. Returns true when a tree was removed. The
   * caller must make sure no other reader is still using the same tree.
   */
  async detachReadOnly(attached: AttachedWorktree): Promise<boolean> {
    const layout = SharedWorkspaceLayout.forRepo(attached.workspace.repo);
    if (!attached.readOnly || attached.path !== layout.readOnlyWorktreePath(attached.branch)) return false;
    return this.deps.gate.withReader(layout.repo, async() => {
      await this.deps.shell.script(attached.workspace.containerName, 'sulla-ws-detach-ro', [
        'main="$1"; wt="$2"',
        'git -C "$main" worktree remove --force "$wt" 2>/dev/null || rm -rf -- "$wt"',
        'git -C "$main" worktree prune',
      ].join('\n'), [attached.workspace.checkoutPath, attached.path], this.gitOptions(layout));
      return true;
    });
  }

  /**
   * Ends a job's writer leases in every shared workspace. A clean, pushed
   * worktree is removed (`worktree remove --force` + `prune`); one with
   * unpushed commits or uncommitted changes, or one git could not inspect,
   * is kept and reported unless `force`. The branch ref is never deleted, so
   * even a forced detach keeps committed work reachable. The lease is
   * released either way: the job is over, and the next writer resumes the
   * kept worktree.
   */
  async detach(jobId: string, options: { force?: boolean } = {}): Promise<DetachReport[]> {
    const leases = (await this.deps.leases.list()).filter(lease => lease.jobId === jobId);
    const reports: DetachReport[] = [];
    for (const lease of leases) {
      reports.push(await this.deps.gate.withReader(lease.repo, () => this.detachLease(lease, !!options.force)));
    }
    return reports;
  }

  /**
   * WorkspaceReset only (it holds the gate as writer, so this never enters
   * it): recreate a branch worktree from origin after a rebuild, keeping
   * whatever lease the branch had. Returns false when the branch was never
   * pushed (its rescued bundle is all that remains).
   */
  async restore(workspace: SharedWorkspace, branch: string): Promise<boolean> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    SharedWorkspaceLayout.assertBranch(branch);
    const onOrigin = await this.deps.shell.script(workspace.containerName, 'sulla-ws-on-origin',
      'git -C "$1" show-ref --verify --quiet "refs/remotes/origin/$2" && echo yes || echo no', [workspace.checkoutPath, branch]);
    if (onOrigin.trim() !== 'yes') return false;
    const { path } = await this.addWorktree(layout, workspace, branch, {}, false);
    await this.deps.store.linkSharedModules(workspace, path);
    return true;
  }

  /**
   * What a worktree holds that origin does not. Fails closed: only a path
   * that does not exist is `missing`; any git error (container down, broken
   * worktree, unreadable repo) is `unknown`, which callers must treat as
   * holding local work (keep it, rescue it).
   */
  async localState(workspace: SharedWorkspace, branch: string, path: string): Promise<WorktreeLocalState> {
    await this.deps.refresher.refresh(workspace).catch(() => undefined);
    try {
      const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-local-state', [
        'set -eu',
        'wt="$1"',
        'if [ ! -e "$wt" ] && [ ! -L "$wt" ]; then echo missing; exit 0; fi',
        'git -C "$wt" rev-parse --is-inside-work-tree >/dev/null',
        'n=$(git -C "$wt" rev-list --count HEAD --not --remotes=origin)',
        's=$(GIT_OPTIONAL_LOCKS=0 git -C "$wt" status --porcelain)',
        'if [ -n "$s" ]; then d=dirty; else d=clean; fi',
        'echo "$n $d"',
      ].join('\n'), [path], { timeoutMs: this.gitTimeoutMs });
      const line = output.trim();
      if (line === 'missing') return { branch, path, unpushedCommits: 0, dirty: false, condition: 'missing' };
      const match = /^(\d+) (dirty|clean)$/.exec(line);
      if (!match) return this.unknownState(branch, path);
      return { branch, path, unpushedCommits: Number(match[1]), dirty: match[2] === 'dirty', condition: 'inspected' };
    } catch {
      return this.unknownState(branch, path);
    }
  }

  /** True when a worktree may hold work origin lacks: unpushed, dirty, or not inspectable. */
  holdsLocalWork(state: WorktreeLocalState): boolean {
    return state.condition === 'unknown' || state.unpushedCommits > 0 || state.dirty;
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

  private unknownState(branch: string, path: string): WorktreeLocalState {
    return { branch, path, unpushedCommits: 0, dirty: false, condition: 'unknown' };
  }

  private async detachLease(lease: StoredLease, force: boolean): Promise<DetachReport> {
    const layout = SharedWorkspaceLayout.forRepo(lease.repo);
    const workspace = this.deps.describe.describe(lease.repo);
    const path = layout.worktreePath(lease.branch);
    return this.queue.run(`${ layout.repo }\n${ lease.branch }`, async() => {
      const localState = await this.localState(workspace, lease.branch, path);
      const keep = !force && this.holdsLocalWork(localState);
      if (!keep && localState.condition !== 'missing') {
        await this.deps.shell.script(workspace.containerName, 'sulla-ws-detach', [
          'main="$1"; wt="$2"',
          '[ ! -L "$wt" ] || { echo "Refusing to remove a symlink worktree path" >&2; exit 73; }',
          'git -C "$main" worktree remove --force "$wt" 2>/dev/null || { [ ! -L "$wt" ] || exit 73; rm -rf -- "$wt"; }',
          'git -C "$main" worktree prune',
        ].join('\n'), [workspace.checkoutPath, path], { ...this.gitOptions(layout), asRoot: true });
      }
      await this.deps.leases.release(layout, lease.branch, lease.jobId);
      return { jobId: lease.jobId, branch: lease.branch, path, removed: !keep && localState.condition !== 'missing', localState };
    });
  }

  private async isWorktreeOn(workspace: SharedWorkspace, path: string, branch: string): Promise<boolean> {
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-worktree-on',
      '[ "$(git -C "$1" symbolic-ref --short -q HEAD 2>/dev/null)" = "$2" ] && echo yes || echo no', [path, branch]);
    return output.trim() === 'yes';
  }

  /**
   * Creates (or resumes) the branch worktree, under git.lock. Origin refs
   * were refreshed by the caller, outside the lock.
   *
   * `cleanLocks` is true only when this job just took the lease from nobody
   * or from a dead job: then an `index.lock`/`HEAD.lock` older than a minute
   * is debris from a writer killed mid-commit and is removed, unless a git
   * process is still running in that worktree. A job re-acquiring its own
   * lease never removes them (its own writer may be committing).
   *
   * A local branch that origin has moved ahead of is fast-forwarded before
   * its worktree is created; a diverged one is left alone and reported. A
   * worktree directory git no longer recognises (crash during `worktree
   * add`) holds no commits and is rebuilt.
   */
  private async addWorktree(layout: SharedWorkspaceLayout, workspace: SharedWorkspace, branch: string,
    options: AttachOptions, cleanLocks: boolean): Promise<{ path: string; originSync?: BranchOriginSync }> {
    const path = layout.worktreePath(branch);
    await this.registerSafeWorktreePaths(workspace, path);
    // Admin entries aren't group-writable after isolation, so prune stale metadata as root.
    await this.deps.shell.script(workspace.containerName, 'sulla-ws-prune-stale',
      'git -C "$1" worktree prune', [workspace.checkoutPath], { ...this.gitOptions(layout), asRoot: true });
    for (const sparsePath of options.sparse ?? []) {
      if (!/^[A-Za-z0-9._/-]+$/.test(sparsePath) || sparsePath.split('/').includes('..')) throw new Error(`Invalid sparse path: ${ sparsePath }`);
    }
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-attach', [
      'set -eu',
      'main="$1"; wt="$2"; branch="$3"; base="$4"; clean="$5"; shift 5',
      // Prints current|ahead|behind|diverged|none for refs/heads/$branch vs origin/$branch.
      'relation() {',
      '  git -C "$main" show-ref --verify --quiet "refs/remotes/origin/$branch" || { echo none; return; }',
      '  l=$(git -C "$main" rev-parse "refs/heads/$branch"); o=$(git -C "$main" rev-parse "refs/remotes/origin/$branch")',
      '  if [ "$l" = "$o" ]; then echo current',
      '  elif git -C "$main" merge-base --is-ancestor "$l" "$o"; then echo behind',
      '  elif git -C "$main" merge-base --is-ancestor "$o" "$l"; then echo ahead',
      '  else echo diverged; fi',
      '}',
      '[ ! -L "$wt" ] || { echo "Refusing to inspect a symlink worktree path" >&2; exit 73; }',
      'if [ -e "$wt" ]; then',
      '  if probe=$(git -C "$wt" rev-parse --is-inside-work-tree 2>&1); then',
      '    head=$(git -C "$wt" symbolic-ref --short -q HEAD || true)',
      '    [ "$head" = "$branch" ] || { echo "Worktree $wt is on ${head:-a detached HEAD}, not $branch" >&2; exit 4; }',
      '    if [ "$clean" = yes ]; then',
      '      busy=no',
      // Any git process whose cwd is inside this worktree (git -C chdirs) still owns its locks.
      '      for p in /proc/[0-9]*; do',
      '        [ "$(cat "$p/comm" 2>/dev/null)" = git ] || continue',
      '        case "$(readlink "$p/cwd" 2>/dev/null)" in "$wt"|"$wt"/*) busy=yes;; esac',
      '      done',
      '      if [ "$busy" = no ]; then',
      '        gd=$(git -C "$wt" rev-parse --absolute-git-dir)',
      `        find "$gd" -maxdepth 1 \\( -name index.lock -o -name HEAD.lock \\) -mmin +${ STALE_GIT_LOCK_MINUTES } -exec rm -f -- {} +`,
      '      fi',
      '    fi',
      // Resumed worktree: never moved (it may hold uncommitted work); report where it stands.
      '    r=$(relation); [ "$r" = none ] && r=new; echo "sync=$r"',
      '    exit 0',
      '  fi',
      '  case "$probe" in *"dubious ownership"*) echo "Refusing to remove existing worktree $wt after Git rejected its ownership: $probe" >&2; exit 73;; esac',
      '  rm -rf -- "$wt"',
      // A crash during `worktree add` leaves its registration locked ("initializing"); unlock so prune drops it.
      '  git -C "$main" worktree unlock "$wt" 2>/dev/null || true',
      'fi',
      'git -C "$main" worktree prune 2>/dev/null || true',
      'mkdir -p "$(dirname "$wt")"',
      'checkout=""; [ "$#" -gt 0 ] && checkout="--no-checkout"',
      'if git -C "$main" show-ref --verify --quiet "refs/heads/$branch"; then',
      '  r=$(relation)',
      // Not checked out anywhere (its worktree is gone), so moving the ref cannot touch any files.
      '  if [ "$r" = behind ]; then',
      '    l=$(git -C "$main" rev-parse "refs/heads/$branch")',
      '    git -C "$main" update-ref "refs/heads/$branch" "refs/remotes/origin/$branch" "$l"',
      '    r=fast-forwarded',
      '  fi',
      '  [ "$r" = none ] && r=new',
      '  git -C "$main" worktree add --quiet $checkout "$wt" "$branch"',
      'elif git -C "$main" show-ref --verify --quiet "refs/remotes/origin/$branch"; then',
      '  r=from-origin',
      '  git -C "$main" worktree add --quiet $checkout --track -b "$branch" "$wt" "origin/$branch"',
      'else',
      '  r=new',
      '  if [ -z "$base" ]; then start=$(git -C "$main" symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main); else start="origin/$base"; fi',
      '  git -C "$main" worktree add --quiet $checkout --no-track -b "$branch" "$wt" "$start"',
      'fi',
      'if [ "$#" -gt 0 ]; then git -C "$wt" sparse-checkout set --cone "$@"; git -C "$wt" read-tree -mu HEAD; fi',
      'echo "sync=$r"',
    ].join('\n'), [workspace.checkoutPath, path, branch, options.base ?? '', cleanLocks ? 'yes' : 'no', ...(options.sparse ?? [])],
    this.gitOptions(layout));
    const reported = /^sync=(\S+)$/m.exec(output)?.[1];
    return { path, originSync: reported && this.originSyncValues.has(reported) ? reported as BranchOriginSync : undefined };
  }

  private gitOptions(layout: SharedWorkspaceLayout) {
    return {
      timeoutMs: this.gitTimeoutMs,
      lock:      { path: layout.gitLock, mode: 'exclusive' as const, waitSeconds: this.gitLockWaitSeconds },
    };
  }

  /** Git's system trust list is root-owned; entries are exact because Git 2.39 does not expand mid-path globs. */
  private async registerSafeWorktreePaths(workspace: SharedWorkspace, worktreePath: string): Promise<void> {
    const main = workspace.checkoutPath;
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const mirror = `${ CONTAINER_GIT_CACHE_ROOT }/${ layout.owner }/${ layout.name }.git`;
    await this.deps.shell.script(workspace.containerName, 'sulla-ws-safe-worktree', [
      'set -eu',
      'main="$1"; wt="$2"; mirror="$3"; cfg=/etc/gitconfig',
      '[ ! -L "$cfg" ]',
      '[ -e "$cfg" ] || install -m 0644 -o 0 -g 0 /dev/null "$cfg"',
      'chown 0:0 "$cfg"; chmod 0644 "$cfg"',
      'git_dir=$(git -c safe.directory="$main" -C "$main" rev-parse --git-common-dir)',
      'case "$git_dir" in /*) ;; *) git_dir="$main/$git_dir" ;; esac',
      '[ "$git_dir" = "$main/.git" ]',
      'for safe in "$mirror" "$main" "$main/.git" "$wt" "$git_dir/worktrees/$(basename "$wt")"; do if ! git config --system --get-all safe.directory 2>/dev/null | grep -Fqx "$safe"; then git config --system --add safe.directory "$safe"; fi; done',
      'chown 0:0 "$cfg"; chmod 0644 "$cfg"',
    ].join('\n'), [main, worktreePath, mirror], { asRoot: true });
  }
}
