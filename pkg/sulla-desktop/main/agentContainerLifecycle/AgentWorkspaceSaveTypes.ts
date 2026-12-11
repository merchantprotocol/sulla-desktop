// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Why a workspace was saved before Sulla removed its container and checkout. */
export type SavedWorkspaceReason = 'parked' | 'finished' | 'stopped' | 'failed' | 'low-disk';

export interface SavedWorkspaceRepo {
  /** Repo path relative to the workspace root (`.` for the root itself). */
  relativePath: string;
  remoteUrl: string;
  /** Remote branch that holds `head` (the agent branch or a `sulla/wip/...` branch). */
  branch: string;
  /** Commit verified on the remote with ls-remote; equals local HEAD at save time. */
  head: string;
  /** Present when uncommitted changes were committed as a WIP commit before the push. */
  wipCommit?: string;
}

/**
 * Durable proof written BEFORE a workspace is removed. Story C (wake re-clone)
 * reads this to recreate the checkout exactly where the agent left it.
 */
export interface SavedWorkspaceRecord {
  persistenceHash: string;
  kind: 'delegated' | 'conversation';
  jobId?: string;
  taskIndex?: number;
  threadId?: string;
  repos: SavedWorkspaceRepo[];
  /** Copy-free summary of work that could not be pushed (stopped/failed agents only). */
  unsavedNotes?: string;
  savedAt: string;
  reason: SavedWorkspaceReason;
}

/** Read side consumed by wake recovery. */
export interface SavedWorkspaceLookup {
  find(persistenceHash: string): Promise<SavedWorkspaceRecord | null>;
  markRestored(persistenceHash: string): Promise<void>;
}

/** Write side used by the prune pass. */
export interface SavedWorkspaceRecordWriter {
  write(record: SavedWorkspaceRecord): Promise<void>;
}
