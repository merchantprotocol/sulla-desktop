// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { SharedWorkspaceLiveSessions } from './SharedWorkspaceLiveSessions';

/** Removes a workspace container so the next ensure recreates it (SharedWorkspaceRegistry.recycleContainer). */
export interface WorkspaceContainerRecycle {
  recycleContainer(repo: string): Promise<void>;
}

/**
 * Workspace containers whose create-time args no longer match the app (a
 * container created with the threat-proxy CA `absent` while the CA is now
 * present). Such a container keeps the threat-proxy watcher in direct mode
 * for as long as it runs (it counts every running `absent` agent workload),
 * and every new session falls back to sandboxed. So it is marked stale and
 * removed as soon as no session of this process runs in it: on the join that
 * found it, or on the last session's close. Only the container goes; the
 * root, worktrees, leases, homes and session dirs are binds and stay, so a
 * parked session resumes into the recreated container on its next join.
 * A failed recycle stays marked and is retried at the next trigger.
 */
export class StaleWorkspaceContainerRecycler {
  private readonly stale = new Map<string, SharedWorkspaceLayout>();

  constructor(
    private readonly live: SharedWorkspaceLiveSessions,
    private readonly registry: WorkspaceContainerRecycle,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  mark(layout: SharedWorkspaceLayout): void {
    this.stale.set(layout.repo, layout);
  }

  isStale(repo: string): boolean {
    return this.stale.has(repo);
  }

  /** Never throws. Recycles `repo` when it is marked stale and idle; otherwise does nothing. */
  async recycleIfIdle(repo: string): Promise<boolean> {
    const layout = this.stale.get(repo);
    if (!layout || !this.live.idle(layout.containerName)) return false;
    this.stale.delete(repo);
    try {
      await this.registry.recycleContainer(repo);
      return true;
    } catch (error) {
      this.stale.set(repo, layout);
      this.warn(`stale workspace container ${ layout.containerName } could not be recycled: ${ (error as Error)?.message ?? String(error) }`);
      return false;
    }
  }
}
