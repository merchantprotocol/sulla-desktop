// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

import {
  AGENT_WORKSPACE_GIT_STATE_SCRIPT,
  AGENT_WORKSPACE_GIT_STATE_WRAPPER,
  AgentWorkspaceGitStateParser,
  type AgentContainerExecPort,
  type AgentWorkspaceGitRepoState,
  type AgentWorkspaceGitStateLogger,
} from './AgentWorkspaceGitStateRecorder';

export interface AgentWorkspaceSweepTarget {
  containerName: string;
  /** The agent's own provider workspace inside the container (its WorkingDir). It is never removed itself. */
  workspaceRoot: string;
}

export interface AgentWorkspaceSweepResult {
  /** Checkouts (in-container paths) that were deleted because everything in them is on a remote. */
  removed:  string[];
  /** Checkouts kept because they hold uncommitted, unpushed or unreadable work. */
  retained: string[];
  error:    string | null;
}

/**
 * When a delegated task has COMPLETED, deletes the git checkouts in its own container
 * workspace whose work is all on a remote: clean tree, no local-only commits on HEAD or
 * any branch, no stash. Any other checkout is kept for recovery and the 24 h prune.
 * When the workspace root itself is a clean, fully pushed git repo, its contents are
 * removed too (the root directory stays): the completed sandboxed task already returned,
 * so nothing in it is needed for recovery.
 *
 * Workers cannot do this themselves reliably: their provider harness moves its working
 * directory into the clone after a `cd`, then refuses `rm -rf <clone>` as "removing a
 * workspace directory", and the workspace root's parent is root-owned. The runtime does
 * it from outside the harness instead, while the container still runs.
 */
export class AgentWorkspaceSettledCheckoutSweeper {
  /** The close reason spawn_agent uses for a task whose result was accepted as completed. */
  static readonly COMPLETED_CLOSE_REASON = 'delegated-job-completed';
  static readonly DEFAULT_TIMEOUT_MS = 30_000;

  /**
   * Re-checks each candidate right before deleting it, so work written after the scan is
   * never lost: `$1` is the workspace root, the rest are repo paths. A repo must resolve to
   * itself (no symlink hops) strictly inside the root, or be the root (then only its
   * contents go), own no active linked worktrees, and contain no nested `.git` repository
   * that is dirty, unpushed, stashed, owns linked worktrees, or cannot be verified. Prints
   * `X\t<path>` for each removal and `K\t<path>` for each kept repo.
   */
  static readonly REMOVE_SCRIPT = [
    'export GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0',
    'g() { git -c safe.directory="*" -c core.fsmonitor=false -c status.showUntrackedFiles=normal "$@"; }',
    'check_repo() { (',
    '  dir=$1',
    '  [ -e "$dir/.git" ] && cd "$dir" 2>/dev/null || exit 1',
    '  [ "$(g rev-parse --show-toplevel 2>/dev/null)" = "$dir" ] || exit 1',
    '  if [ -d "$dir/.git/worktrees" ]; then',
    '    wt=$(ls -A "$dir/.git/worktrees" 2>/dev/null) || exit 1',
    '    [ -z "$wt" ] || exit 1',
    '  fi',
    '  gd=$(g rev-parse --git-dir 2>/dev/null) && [ -n "$gd" ] || exit 1',
    '  if [ -d "$gd/worktrees" ]; then',
    '    wt=$(ls -A "$gd/worktrees" 2>/dev/null) || exit 1',
    '    [ -z "$wt" ] || exit 1',
    '  fi',
    '  g rev-parse --verify --quiet HEAD >/dev/null 2>&1 || exit 1',
    '  out=$(g status --porcelain 2>/dev/null) && [ -z "$out" ] || exit 1',
    '  n=$(g rev-list --count HEAD --branches --not --remotes 2>/dev/null) && [ "$n" = 0 ] || exit 1',
    '  g rev-parse --verify --quiet refs/stash >/dev/null 2>&1 && exit 1',
    '  exit 0',
    '); }',
    'check_nested() { (',
    '  cd "$1" 2>/dev/null || exit 1',
    '  { find . -xdev -path ./.git -prune -o -name .git -print -prune 2>/dev/null || printf "!find-error\\n"; } | while IFS= read -r m; do',
    '    [ "$m" = "!find-error" ] && exit 1',
    '    rel=${m#./}',
    '    sub="$1/${rel%/.git}"',
    '    [ "$(realpath "$sub" 2>/dev/null)" = "$sub" ] && check_repo "$sub" || exit 1',
    '  done',
    '); }',
    'root=$1; shift',
    '[ -n "$root" ] && [ "$root" != / ] && [ "$(realpath "$root" 2>/dev/null)" = "$root" ] || exit 73',
    'for d in "$@"; do',
    '  case "$d" in "$root"|"$root"/*) ;; *) printf "K\\t%s\\n" "$d"; continue ;; esac',
    '  [ "$(realpath "$d" 2>/dev/null)" = "$d" ] || { printf "K\\t%s\\n" "$d"; continue; }',
    '  check_repo "$d" && check_nested "$d" || { printf "K\\t%s\\n" "$d"; continue; }',
    '  cd /',
    '  if [ "$d" = "$root" ]; then find "$d" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + ; else rm -rf -- "$d"; fi',
    '  [ -e "$d/.git" ] && printf "K\\t%s\\n" "$d" || printf "X\\t%s\\n" "$d"',
    'done',
  ].join('\n');

  constructor(
    private readonly containerExec: AgentContainerExecPort,
    private readonly logger: AgentWorkspaceGitStateLogger,
    private readonly timeoutMs = AgentWorkspaceSettledCheckoutSweeper.DEFAULT_TIMEOUT_MS,
    private readonly parser = new AgentWorkspaceGitStateParser(),
  ) {}

  /** True only for the close of a task that finished with an accepted result. */
  appliesTo(closeReason: string): boolean {
    return closeReason === AgentWorkspaceSettledCheckoutSweeper.COMPLETED_CLOSE_REASON;
  }

  /** Never throws: a failure keeps every checkout and is reported on the result. */
  async sweep(target: AgentWorkspaceSweepTarget): Promise<AgentWorkspaceSweepResult> {
    const root = path.posix.normalize(target.workspaceRoot);
    if (!path.posix.isAbsolute(root) || root === '/' || root !== target.workspaceRoot) {
      return { removed: [], retained: [], error: 'workspace root is not a normalized absolute path' };
    }
    try {
      const repos = await this.scan(target.containerName, root);
      const { candidates, retained } = this.select(root, repos);
      if (!candidates.length) {
        if (retained.length) this.logger.info(`[AgentWorkspaceSweep] ${ target.containerName } kept ${ retained.length } checkout(s) with local work`);
        return { removed: [], retained, error: null };
      }
      const stdout = await this.containerExec.exec(
        target.containerName,
        ['sh', '-c', AgentWorkspaceSettledCheckoutSweeper.REMOVE_SCRIPT, 'sulla-workspace-sweep', root, ...candidates],
        this.timeoutMs,
      );
      const removed: string[] = [];
      for (const line of stdout.split('\n')) {
        const [kind, repoPath] = line.split('\t');
        if (kind === 'X' && repoPath) removed.push(repoPath);
        else if (kind === 'K' && repoPath) retained.push(repoPath);
      }
      this.logger.info(`[AgentWorkspaceSweep] ${ target.containerName } removed ${ removed.length } pushed checkout(s), kept ${ retained.length }`);
      return { removed, retained, error: null };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`[AgentWorkspaceSweep] ${ target.containerName } workspace sweep skipped: ${ message }`);
      return { removed: [], retained: [], error: message };
    }
  }

  private async scan(containerName: string, root: string): Promise<AgentWorkspaceGitRepoState[]> {
    const innerSeconds = String(Math.max(1, Math.floor(this.timeoutMs / 1000) - 1));
    const stdout = await this.containerExec.exec(
      containerName,
      ['sh', '-c', AGENT_WORKSPACE_GIT_STATE_WRAPPER, 'sulla-git-state-wrapper', innerSeconds, AGENT_WORKSPACE_GIT_STATE_SCRIPT, root],
      this.timeoutMs,
    );
    const scan = this.parser.parse(stdout);
    // An unfinished or failed scan of the root may have missed a dirty repo that a parent
    // removal would delete. Errors under /tmp or $HOME (also scanned by the shared script) do not matter here.
    const rootErrors = scan.scanErrors.filter(entry => entry === root || entry.startsWith(`${ root }/`) || entry.startsWith(`${ root } `));
    if (!scan.completed || rootErrors.length) throw new Error('git repository scan of the workspace did not complete');
    return scan.repos.filter(repo => repo.path === root || repo.path.startsWith(`${ root }/`));
  }

  /**
   * A repo is removable when it is clean and fully pushed, no repo that must be kept lives
   * inside it (a nested clone the parent ignores would otherwise be deleted with it), and it
   * does not live inside a repo that must be kept (a clean submodule or nested checkout must
   * not be deleted out from under a retained parent repo).
   */
  private select(root: string, repos: AgentWorkspaceGitRepoState[]): { candidates: string[]; retained: string[] } {
    const settled = (repo: AgentWorkspaceGitRepoState) => Boolean(repo.head) && repo.dirtyFiles === 0 && repo.unpushedCommits === 0;
    const kept = repos.filter(repo => !settled(repo)).map(repo => repo.path);
    const inside = (parent: string, child: string) => parent === root ? child !== root : child.startsWith(`${ parent }/`);
    const removable = repos
      .filter(repo => settled(repo) && !kept.some(keptPath => inside(repo.path, keptPath) || inside(keptPath, repo.path)))
      .map(repo => repo.path);
    // A removable repo inside another removable repo goes with its parent.
    const candidates = removable.filter(repoPath => !removable.some(parent => parent !== repoPath && inside(parent, repoPath)));
    const retained = [...kept, ...repos.filter(repo => settled(repo) && !removable.includes(repo.path)).map(repo => repo.path)];

    return { candidates, retained };
  }
}
