// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import { KeyedSingleFlight } from './WorkspaceConcurrency';
import type { WorkspaceContainerShell } from './WorkspaceContainerShell';
import type { SharedWorkspace, WorkspaceMirrorSource } from './SharedWorkspaceTypes';

export interface WorkspaceOriginRefresherOptions {
  /** A refresh younger than this is reused. Default 10 s. */
  ttlMs?:          number;
  fetchTimeoutMs?: number;
  now?:            () => number;
}

/**
 * Keeps a workspace's `refs/remotes/origin/*` fresh: the VM mirror fetches
 * from GitHub, then the main checkout fetches from the mirror (token-free).
 *
 * Runs at most once per repo per TTL, single-flighted, and never under the
 * repo's git.lock: 150 agents joining at once share one fetch and only the
 * short `worktree add`/ref update is serialized. A mirror failure is thrown
 * (as before); a failed workspace fetch is tolerated, because stale origin
 * refs only make work look unpushed (kept), never lost. Failures are not
 * cached.
 */
export class WorkspaceOriginRefresher {
  private readonly flights = new KeyedSingleFlight<void>();
  private readonly refreshedAt = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly shell: WorkspaceContainerShell,
    private readonly mirror: WorkspaceMirrorSource,
    options: WorkspaceOriginRefresherOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? 10_000;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? 2 * 60_000;
    this.now = options.now ?? Date.now;
  }

  async refresh(workspace: SharedWorkspace): Promise<void> {
    const layout = SharedWorkspaceLayout.forRepo(workspace.repo);
    const at = this.refreshedAt.get(layout.repo);
    if (at !== undefined && this.now() - at < this.ttlMs) return;
    await this.flights.run(layout.repo, async() => {
      await this.mirror.ensure(layout.owner, layout.name);
      await this.shell.script(workspace.containerName, 'sulla-ws-fetch',
        [
          'set -eu',
          'main="$1"; git_dir="$main/.git"',
          'env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$main" fetch --prune --quiet mirror || true',
          'env -i HOME=/nonexistent XDG_CONFIG_HOME=/nonexistent PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 git -c safe.directory="$main" -c safe.directory="$main/.git" -c core.excludesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null -C "$main" pack-refs --all --prune || true',
          '[ -d "$git_dir" ] && [ ! -L "$git_dir" ] && [ -f "$git_dir/config" ] && [ ! -L "$git_dir/config" ] || exit 73',
          'chown 0:0 "$git_dir/config"; chmod 0644 "$git_dir/config"',
          'if [ -e "$git_dir/packed-refs" ] || [ -L "$git_dir/packed-refs" ]; then [ -f "$git_dir/packed-refs" ] && [ ! -L "$git_dir/packed-refs" ] || exit 73; chown 0:0 "$git_dir/packed-refs"; chmod 0644 "$git_dir/packed-refs"; fi',
        ].join('\n'), [workspace.checkoutPath], { timeoutMs: this.fetchTimeoutMs, asRoot: true });
      this.refreshedAt.set(layout.repo, this.now());
    });
  }

  /** Forget the last refresh (after a reset rebuilt the checkout). */
  invalidate(repo: string): void {
    this.refreshedAt.delete(SharedWorkspaceLayout.forRepo(repo).repo);
  }
}
