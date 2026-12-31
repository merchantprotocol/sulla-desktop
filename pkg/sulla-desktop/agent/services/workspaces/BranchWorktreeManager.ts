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
import {
  SHARED_GIT_PERMISSIONS, SESSION_WORKTREE_PERMISSIONS, WORKTREE_GIT_CONFIG_SECURITY, WORKTREE_GIT_SECURITY,
} from './SharedWorkspaceSession';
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
        'main="$1"; wt="$2"; branch="$3"; tree_permissions="$4"; git_permissions="$5"',
        WORKTREE_GIT_SECURITY,
        WORKTREE_GIT_CONFIG_SECURITY,
        'git_main() { env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -C "$main" "$@"; }',
        'git_main show-ref --verify --quiet "refs/remotes/origin/$branch" || { echo "Branch $branch is not on origin" >&2; exit 3; }',
        '[ ! -L "$wt" ] || { echo "Refusing to inspect a symlink worktree path" >&2; exit 73; }',
        'assert_configs() { main_git=$(realpath -e -- "$main/.git") || exit 73; secure_git_config "$main_git/config" "$main/.git" "$main_git"; secure_git_config "$gd/config.worktree" "$gd" "$gd" yes; }',
        'rebase_tree() { uid=$(stat -c %u "$main"); gid=$(stat -c %g "$main"); node -e "$tree_permissions" "$wt" "$uid" "$gid" shared; }',
        'prepare_new() { base_uid=$(stat -c %u "$main"); base_gid=$(stat -c %g "$main"); admin_uid=$(stat -c %u "$gd"); [ "$admin_uid" = "$base_uid" ] || [ "$admin_uid" = 0 ] || exit 73; node -e "$git_permissions" base "$main/.git" "$base_uid" "$base_uid" "$base_gid" "$wt"; [ "$(stat -c %u "$gd")" = "$base_uid" ] || exit 73; node -e "$tree_permissions" "$wt" "$base_uid" "$base_gid" shared; resolve_admin || exit 73; }',
        'cleanup_init() { [ "${init_pending:-no}" = yes ] || return 0; init_pending=no; git_main worktree unlock "$wt" 2>/dev/null || true; git_main worktree remove --force "$wt" 2>/dev/null || true; git_main worktree prune 2>/dev/null || true; }',
        'init_pending=no; trap cleanup_init EXIT',
        'if [ -e "$wt" ]; then',
        '  allow_root_owner=yes; resolve_admin || { echo "Refusing to replace unrecognized worktree $wt" >&2; exit 73; }; allow_root_owner=no',
        '  lock_reason=',
        '  if [ -e "$gd/locked" ] || [ -L "$gd/locked" ]; then lock_reason=$(read_git_metadata "$gd/locked") || { echo "Refusing to inspect worktree lock metadata" >&2; exit 73; }; fi',
        '  if [ "$lock_reason" = sulla-initializing ]; then',
        '    base_uid=$(stat -c %u "$main") || exit 73',
        '    [ "$owner_uid" = 0 ] || [ "$owner_uid" = "$base_uid" ] || { echo "Refusing to remove session-owned initializing worktree $wt" >&2; exit 73; }',
        '    git_main worktree unlock "$wt" || exit 73',
        '    git_main worktree remove --force "$wt" || exit 73',
        '    git_main worktree prune || exit 73',
        '  else',
        '    [ "$owner_uid" != 0 ] || { echo "Refusing to resume an unlocked root-owned worktree $wt" >&2; exit 73; }',
        '    git_worktree rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "Refusing to replace uninspectable worktree $wt" >&2; exit 73; }',
        '    git_worktree checkout --quiet --force --detach "origin/$branch"',
        '    assert_configs; rebase_tree; exit 0',
        '  fi',
        'fi',
        // A crash during `worktree add` leaves its registration locked ("initializing"); unlock so prune drops it.
        'git_main worktree unlock "$wt" 2>/dev/null || true',
        'git_main worktree prune 2>/dev/null || true',
        'mkdir -p "$(dirname "$wt")"',
        'init_pending=yes',
        'git_main worktree add --quiet --detach --no-checkout --lock --reason sulla-initializing "$wt" "origin/$branch"',
        'allow_root_owner=yes; resolve_admin || { echo "New worktree failed admin-directory validation" >&2; exit 73; }',
        'prepare_new',
        'allow_root_owner=no',
        'git_optional_locks=1; git_worktree reset --hard HEAD',
        'git_main worktree unlock "$wt"',
        'assert_configs',
        'init_pending=no; trap - EXIT',
      ].join('\n'), [workspace.checkoutPath, path, branch, SESSION_WORKTREE_PERMISSIONS, SHARED_GIT_PERMISSIONS], { ...this.gitOptions(layout), asRoot: true });
      await this.registerSafeWorktreePaths(workspace, path);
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
        'set -eu',
        'main="$1"; wt="$2"',
        '[ ! -L "$wt" ] || { echo "Refusing to remove a symlink worktree path" >&2; exit 73; }',
        WORKTREE_GIT_SECURITY,
        'git_main() { env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$main" "$@"; }',
        'resolve_admin || { echo "Refusing to remove unrecognized worktree metadata" >&2; exit 73; }',
        'git_main worktree remove --force "$wt"',
        'git_main worktree prune',
      ].join('\n'), [attached.workspace.checkoutPath, attached.path], { ...this.gitOptions(layout), asRoot: true });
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
        'wt="$1"; main="$2"',
        WORKTREE_GIT_SECURITY,
        'if [ ! -e "$wt" ] && [ ! -L "$wt" ]; then echo missing; exit 0; fi',
        'if ! resolve_admin; then echo unknown; exit 0; fi',
        'err=$(mktemp)',
        "trap 'rm -f -- \"$err\"' EXIT",
        'if probe=$(git_worktree rev-parse --is-inside-work-tree 2>"$err"); then :; else echo unknown; exit 0; fi',
        "if grep -Eiq 'could not open directory|Permission denied|fatal:|dubious ownership' \"$err\"; then echo unknown; exit 0; fi",
        'if n=$(git_worktree rev-list --count HEAD --not --remotes=origin 2>"$err"); then :; else echo unknown; exit 0; fi',
        "if grep -Eiq 'could not open directory|Permission denied|fatal:|dubious ownership' \"$err\"; then echo unknown; exit 0; fi",
        'if s=$(git_worktree status --porcelain 2>"$err"); then :; else echo unknown; exit 0; fi',
        "if grep -Eiq 'could not open directory|Permission denied|fatal:|dubious ownership' \"$err\"; then echo unknown; exit 0; fi",
        'if [ -n "$s" ]; then d=dirty; else d=clean; fi',
        'echo "$n $d"',
      ].join('\n'), [path, workspace.checkoutPath], { timeoutMs: this.gitTimeoutMs, asRoot: true });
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
          'set -eu',
          'main="$1"; wt="$2"; force="$3"',
          '[ ! -L "$wt" ] || { echo "Refusing to remove a symlink worktree path" >&2; exit 73; }',
          WORKTREE_GIT_SECURITY,
          'git_main() { env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$main" "$@"; }',
          'resolve_admin || { echo "Refusing to remove unrecognized worktree metadata" >&2; exit 73; }',
          'if [ "$force" = yes ]; then git_main worktree remove --force --force "$wt"; else git_main worktree remove --force "$wt"; fi',
          'git_main worktree prune',
        ].join('\n'), [workspace.checkoutPath, path, force ? 'yes' : 'no'], { ...this.gitOptions(layout), asRoot: true });
      }
      await this.deps.leases.release(layout, lease.branch, lease.jobId);
      return { jobId: lease.jobId, branch: lease.branch, path, removed: !keep && localState.condition !== 'missing', localState };
    });
  }

  private async isWorktreeOn(workspace: SharedWorkspace, path: string, branch: string): Promise<boolean> {
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-worktree-on', [
      'set -eu',
      'main="$1"; wt="$2"; branch="$3"',
      WORKTREE_GIT_SECURITY,
      'if [ ! -e "$wt" ] && [ ! -L "$wt" ]; then echo no; exit 0; fi',
      '[ ! -L "$wt" ] || { echo "Refusing to inspect a symlink worktree path" >&2; exit 73; }',
      'resolve_admin || { echo "Refusing to inspect unrecognized worktree metadata" >&2; exit 73; }',
      'if head=$(git_worktree symbolic-ref --short -q HEAD 2>/dev/null); then [ "$head" = "$branch" ] && echo yes || echo no; else echo no; fi',
    ].join('\n'), [workspace.checkoutPath, path, branch], { asRoot: true });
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
   * existing worktree path whose gitfile/admin/back-pointer cannot be
   * validated is left untouched and fails closed; its contents may be user work.
   */
  private async addWorktree(layout: SharedWorkspaceLayout, workspace: SharedWorkspace, branch: string,
    options: AttachOptions, cleanLocks: boolean): Promise<{ path: string; originSync?: BranchOriginSync }> {
    const path = layout.worktreePath(branch);
    await this.registerSafeWorktreePaths(workspace, path);
    // Admin entries aren't group-writable after isolation, so prune stale metadata as root.
    await this.deps.shell.script(workspace.containerName, 'sulla-ws-prune-stale',
      'env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$1" -c safe.directory="$1/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$1" worktree prune',
      [workspace.checkoutPath], { ...this.gitOptions(layout), asRoot: true });
    for (const sparsePath of options.sparse ?? []) {
      if (!/^[A-Za-z0-9._/-]+$/.test(sparsePath) || sparsePath.split('/').includes('..')) throw new Error(`Invalid sparse path: ${ sparsePath }`);
    }
    const output = await this.deps.shell.script(workspace.containerName, 'sulla-ws-attach', [
      'set -eu',
      'main="$1"; wt="$2"; branch="$3"; base="$4"; clean="$5"; tree_permissions="$6"; git_permissions="$7"; shift 7',
      WORKTREE_GIT_SECURITY,
      WORKTREE_GIT_CONFIG_SECURITY,
      'git_main() { env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null -C "$main" "$@"; }',
      'assert_configs() { main_git=$(realpath -e -- "$main/.git") || exit 73; secure_git_config "$main_git/config" "$main/.git" "$main_git"; secure_git_config "$gd/config.worktree" "$gd" "$gd" yes; }',
      'prepare_new() { base_uid=$(stat -c %u "$main"); base_gid=$(stat -c %g "$main"); admin_uid=$(stat -c %u "$gd"); [ "$admin_uid" = "$base_uid" ] || [ "$admin_uid" = 0 ] || exit 73; node -e "$git_permissions" base "$main/.git" "$base_uid" "$base_uid" "$base_gid" "$wt"; [ "$(stat -c %u "$gd")" = "$base_uid" ] || exit 73; node -e "$tree_permissions" "$wt" "$base_uid" "$base_gid" shared; resolve_admin || exit 73; }',
      'cleanup_init() { [ "${init_pending:-no}" = yes ] || return 0; init_pending=no; git_main worktree unlock "$wt" 2>/dev/null || true; git_main worktree remove --force "$wt" 2>/dev/null || true; git_main worktree prune 2>/dev/null || true; }',
      'init_pending=no; trap cleanup_init EXIT',
      'created=no',
      // Prints current|ahead|behind|diverged|none for refs/heads/$branch vs origin/$branch.
      'relation() {',
      '  git_main show-ref --verify --quiet "refs/remotes/origin/$branch" || { echo none; return; }',
      '  l=$(git_main rev-parse "refs/heads/$branch"); o=$(git_main rev-parse "refs/remotes/origin/$branch")',
      '  if [ "$l" = "$o" ]; then echo current',
      '  elif git_main merge-base --is-ancestor "$l" "$o"; then echo behind',
      '  elif git_main merge-base --is-ancestor "$o" "$l"; then echo ahead',
      '  else echo diverged; fi',
      '}',
      '[ ! -L "$wt" ] || { echo "Refusing to inspect a symlink worktree path" >&2; exit 73; }',
      'if [ -e "$wt" ]; then',
      '  allow_root_owner=yes; resolve_admin || { echo "Refusing to replace unrecognized worktree $wt" >&2; exit 73; }; allow_root_owner=no',
      '  lock_reason=',
      '  if [ -e "$gd/locked" ] || [ -L "$gd/locked" ]; then lock_reason=$(read_git_metadata "$gd/locked") || { echo "Refusing to inspect worktree lock metadata" >&2; exit 73; }; fi',
      '  if [ "$lock_reason" = sulla-initializing ]; then',
      '    base_uid=$(stat -c %u "$main") || exit 73',
      '    [ "$owner_uid" = 0 ] || [ "$owner_uid" = "$base_uid" ] || { echo "Refusing to remove session-owned initializing worktree $wt" >&2; exit 73; }',
      '    git_main worktree unlock "$wt" || exit 73',
      '    git_main worktree remove --force "$wt" || exit 73',
      '    git_main worktree prune || exit 73',
      '  else',
      '    [ "$owner_uid" != 0 ] || { echo "Refusing to resume an unlocked root-owned worktree $wt" >&2; exit 73; }',
      '    git_worktree rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "Refusing to replace uninspectable worktree $wt" >&2; exit 73; }',
      '    head=$(git_worktree symbolic-ref --short -q HEAD || true)',
      '    [ "$head" = "$branch" ] || { echo "Worktree $wt is on ${head:-a detached HEAD}, not $branch" >&2; exit 4; }',
      '    if [ "$clean" = yes ]; then',
      '      busy=no',
      // Any git process whose cwd is inside this worktree still owns its locks.
      '      for p in /proc/[0-9]*; do',
      '        [ "$(cat "$p/comm" 2>/dev/null)" = git ] || continue',
      '        case "$(readlink "$p/cwd" 2>/dev/null)" in "$wt"|"$wt"/*) busy=yes;; esac',
      '      done',
      '      if [ "$busy" = no ]; then',
      `        setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs -- env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin find "$gd" -maxdepth 1 \\( -name index.lock -o -name HEAD.lock \\) -mmin +${ STALE_GIT_LOCK_MINUTES } -delete`,
      '      fi',
      '    fi',
      // Resumed worktree: never moved (it may hold uncommitted work); report where it stands.
      '    r=$(relation); [ "$r" = none ] && r=new; echo "sync=$r"; assert_configs; echo "created=no"; exit 0',
      '  fi',
      'fi',
      // A crash can leave a locked registration after its path is absent; only then unlock and prune it.
      'git_main worktree unlock "$wt" 2>/dev/null || true',
      'created=yes',
      'git_main worktree prune 2>/dev/null || true',
      'mkdir -p "$(dirname "$wt")"',
      'init_pending=yes',
      'if git_main show-ref --verify --quiet "refs/heads/$branch"; then',
      '  r=$(relation)',
      // Not checked out anywhere (its worktree is gone), so moving the ref cannot touch any files.
      '  if [ "$r" = behind ]; then',
      '    l=$(git_main rev-parse "refs/heads/$branch")',
      '    git_main update-ref "refs/heads/$branch" "refs/remotes/origin/$branch" "$l"',
      '    r=fast-forwarded',
      '  fi',
      '  [ "$r" = none ] && r=new',
      '  git_main worktree add --quiet --no-checkout --lock --reason sulla-initializing "$wt" "$branch"',
      'elif git_main show-ref --verify --quiet "refs/remotes/origin/$branch"; then',
      '  r=from-origin',
      '  git_main worktree add --quiet --no-checkout --lock --reason sulla-initializing --track -b "$branch" "$wt" "origin/$branch"',
      'else',
      '  r=new',
      '  if [ -z "$base" ]; then start=$(git_main symbolic-ref -q --short refs/remotes/origin/HEAD || echo origin/main); else start="origin/$base"; fi',
      '  git_main worktree add --quiet --no-checkout --lock --reason sulla-initializing --no-track -b "$branch" "$wt" "$start"',
      'fi',
      'allow_root_owner=yes; resolve_admin || { echo "New worktree failed admin-directory validation" >&2; exit 73; }',
      'prepare_new',
      'allow_root_owner=no',
      'git_optional_locks=1',
      'if [ "$#" -gt 0 ]; then git_main config extensions.worktreeConfig true; git_worktree sparse-checkout set --cone "$@"; git_worktree read-tree -mu HEAD; else git_worktree reset --hard HEAD; fi',
      'git_main worktree unlock "$wt"',
      'assert_configs',
      'init_pending=no; trap - EXIT',
      'echo "sync=$r"',
      'echo "created=$created"',
    ].join('\n'), [workspace.checkoutPath, path, branch, options.base ?? '', cleanLocks ? 'yes' : 'no', SESSION_WORKTREE_PERMISSIONS, SHARED_GIT_PERMISSIONS, ...(options.sparse ?? [])],
    { ...this.gitOptions(layout), asRoot: true });
    await this.registerSafeWorktreePaths(workspace, path);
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
      'main="$1"; wt="$2"; mirror="$3"; cfg=/etc/gitconfig; gd=""',
      '[ ! -L "$main" ] && [ ! -L "$wt" ] || exit 73',
      'main=$(realpath -e -- "$main"); wt=$(realpath -m -- "$wt")',
      WORKTREE_GIT_SECURITY,
      'if [ -e "$wt" ] || [ -L "$wt" ]; then allow_root_owner=yes; resolve_admin || { echo "Refusing to trust unrecognized worktree metadata" >&2; exit 73; }; allow_root_owner=no; fi',
      '[ ! -L "$cfg" ]',
      '[ -e "$cfg" ] || install -m 0644 -o 0 -g 0 /dev/null "$cfg"',
      'chown 0:0 "$cfg"; chmod 0644 "$cfg"',
      '[ -d "$main/.git" ] && [ ! -L "$main/.git" ]',
      'git_dir=$(realpath -e -- "$main/.git")',
      'for safe in "$mirror" "$main" "$git_dir" "$wt"; do if ! git config --system --get-all safe.directory 2>/dev/null | grep -Fqx "$safe"; then git config --system --add safe.directory "$safe"; fi; done',
      'if [ -n "$gd" ] && ! git config --system --get-all safe.directory 2>/dev/null | grep -Fqx "$gd"; then git config --system --add safe.directory "$gd"; fi',
      'chown 0:0 "$cfg"; chmod 0644 "$cfg"',
    ].join('\n'), [main, worktreePath, mirror], { asRoot: true });
  }
}
