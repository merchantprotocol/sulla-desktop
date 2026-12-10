// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

export interface GuestWorkspaceCleanupDecision {
  remove: boolean;
  reason: string;
  /**
   * The workspace is a stable conversation workspace that the next turn
   * reopens. It is kept by design, so it is not a recovery workspace.
   */
  persistent?: boolean;
}

export interface GuestWorkspaceCleanupInspectorOptions {
  /** Job-scoped workspaces created for one container run (runtime/agents). */
  ephemeralRoot:  string;
  /** Stable per-conversation workspaces reused across turns (runtime/conversations). */
  persistentRoot: string;
}

export const RETAINED_WORKSPACE_REASON = 'legacy guest workspaces are left for the manual Storage & cleanup UI';

/**
 * Legacy guest workspaces are never removed by worker-container cleanup. New
 * worker workspaces live in retained container layers; this inspector remains
 * only to make old workspace paths explicitly manual-cleanup-only.
 */
export class GuestWorkspaceCleanupInspector {
  constructor(private readonly options: GuestWorkspaceCleanupInspectorOptions) {}

  async inspect(workspacePath: string): Promise<GuestWorkspaceCleanupDecision> {
    const resolved = path.posix.resolve(workspacePath);
    const persistent = GuestWorkspaceCleanupInspector.isUnder(resolved, this.options.persistentRoot);
    if (!persistent && !GuestWorkspaceCleanupInspector.isUnder(resolved, this.options.ephemeralRoot)) {
      throw new Error(`Guest workspace is outside the agent workspace roots: ${ workspacePath }`);
    }
    return { remove: false, persistent, reason: RETAINED_WORKSPACE_REASON };
  }

  private static isUnder(candidate: string, root: string): boolean {
    return candidate.startsWith(`${ root }/`);
  }
}
