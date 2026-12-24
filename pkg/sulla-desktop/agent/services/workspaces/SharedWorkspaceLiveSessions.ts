// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SharedWorkspaceSessionBusyError } from './SharedWorkspaceErrors';

/**
 * The sessions this app process has joined (or is joining) per holder
 * (`jobId#taskIndex`) and per workspace container. One holder has at most
 * one live session: a second join for the same task would put two
 * lifecycles on one worktree, lease, home and session dir, and the first
 * close would pull them out from under the second. It also tells the stale
 * container recycler when a workspace container has no session running in
 * it. Sessions of other Sulla processes are not seen (one desktop app per VM).
 */
export class SharedWorkspaceLiveSessions {
  private readonly holders = new Map<string, string>();

  /** Claims `holderId` in `containerName`; throws SharedWorkspaceSessionBusyError when it is already live. */
  claim(holderId: string, containerName: string): void {
    const current = this.holders.get(holderId);
    if (current !== undefined) throw new SharedWorkspaceSessionBusyError(holderId, current);
    this.holders.set(holderId, containerName);
  }

  release(holderId: string): void {
    this.holders.delete(holderId);
  }

  /** True when no claimed session runs in `containerName`. */
  idle(containerName: string): boolean {
    for (const name of this.holders.values()) if (name === containerName) return false;
    return true;
  }

  /** True when no claimed session other than `holderId`'s runs in `containerName`. */
  idleExcept(containerName: string, holderId: string): boolean {
    for (const [holder, name] of this.holders) if (name === containerName && holder !== holderId) return false;
    return true;
  }
}
