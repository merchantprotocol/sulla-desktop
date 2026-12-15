// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** One repository a removed agent workspace held, as saved before removal (Story B owns the writer). */
export interface SavedWorkspaceRepo {
  /** Path relative to the container's working directory (the provider workspace path). */
  relativePath:    string;
  /** Credential-free remote URL. */
  remoteUrl:       string;
  /** The ref actually pushed and verified on the remote (a `sulla/wip/...` branch when one was used). */
  branch:          string;
  /** Sha of that remote ref when it was verified. */
  head:            string;
  /** Commit made on top of the work for uncommitted changes; when present it is the commit to restore. */
  wipCommit?:      string;
  /** The branch the agent was on when it differs from the pushed ref. */
  originalBranch?: string;
  /** Other branch names pushed for this repository while the workspace was saved. */
  additionalBranches?: string[];
}

/**
 * A repository whose push was impossible, kept as a verified git bundle on the
 * Mac next to the record (Story B's AgentWorkspaceBundleArchive writes it).
 */
export interface SavedWorkspaceBundleRef {
  /** Repo path relative to the workspace root (`.` for the root itself). */
  relativePath:    string;
  /** Credential-free origin URL; absent when the repo had no origin. */
  remoteUrl?:      string;
  /** Local branch HEAD was on when bundled. */
  branch:          string;
  /** HEAD at bundle time (the WIP commit when one was made). */
  head:            string;
  wipCommit?:      string;
  originalBranch?: string;
  /** Absolute Mac path: userData/agent-workspace-save-records/<hash>/<slug>.bundle. */
  path:            string;
  bytes:           number;
  sha256:          string;
}

/** Durable receipt that a workspace's work is on GitHub, keyed by persistence hash. */
export interface SavedWorkspaceRecord {
  persistenceHash: string;
  kind:            'delegated' | 'conversation';
  jobId?:          string;
  taskIndex?:      number;
  threadId?:       string;
  repos:           SavedWorkspaceRepo[];
  /** Work that could not be pushed (stopped/failed/low-disk saves only). */
  bundles?:        SavedWorkspaceBundleRef[];
  unsavedNotes?:   string;
  savedAt:         string;
  reason:          'parked' | 'finished' | 'stopped' | 'failed' | 'low-disk';
}

/** Read side of the saved-workspace store. */
export interface SavedWorkspaceLookup {
  find(persistenceHash: string): Promise<SavedWorkspaceRecord | null>;
  markRestored(persistenceHash: string): Promise<void>;
}

/**
 * Shared main-process per-persistence-hash gate (Story B owns the
 * implementation, AgentWorkspaceRemovalGate). Removal holds it across
 * save -> verify -> record -> docker rm; a wake holds it from inventory
 * through restore, so neither ever sees the other's half-finished state.
 */
export interface AgentWorkspaceRemovalGatePort {
  runExclusive<T>(persistenceHash: string, fn: () => Promise<T>): Promise<T>;
  isHeld(persistenceHash: string): boolean;
}

export type ContainerStopReason = 'park' | 'close' | 'idle' | 'stop';

/** Optional hook the launcher calls just before it records git state and stops a container (Story A implements). */
export interface ContainerBeforeStopHook {
  beforeStop(ctx: { containerName: string; persistenceHash: string; reason: ContainerStopReason }): Promise<void>;
}

/** Where a restore clones into: a freshly started agent container. */
export interface AgentWorkspaceRestoreTarget {
  persistenceHash: string;
  containerName:   string;
  /** In-container working directory (provider workspace path) that `relativePath` resolves against. */
  workspaceRoot:   string;
}

/** One clone to perform. Without `commit` the remote branch tip is checked out. */
export interface RestoreRepoRequest {
  relativePath: string;
  remoteUrl:    string;
  branch:       string;
  commit?:      string;
}

/** Clones one repository inside the target container and reports the HEAD it ended on. */
export interface WorkspaceRepoCloner {
  clone(target: AgentWorkspaceRestoreTarget, repo: RestoreRepoRequest, absolutePath: string, timeoutMs: number): Promise<RestoredRepo>;
}

/** Re-creates one bundled repository inside the target container at its saved commit. */
export interface WorkspaceBundleRestorer {
  restore(target: AgentWorkspaceRestoreTarget, bundle: SavedWorkspaceBundleRef, absolutePath: string, timeoutMs: number): Promise<RestoredRepo>;
}

/** Fallback source: the git-state receipt the launcher wrote at the container's last close (manual `docker rm`). */
export interface WorkspaceGitStateReceiptReader {
  read(persistenceHash: string): Promise<ReceiptRepo[] | null>;
}

/** The subset of a receipt repo (AgentWorkspaceGitRepoState) the fallback needs. */
export interface ReceiptRepo {
  path:            string;
  branch:          string | null;
  head:            string | null;
  upstream:        string | null;
  remoteUrl?:      string | null;
  dirtyFiles:      number;
  unpushedCommits: number;
}

export interface RestoredRepo {
  relativePath: string;
  branch:       string;
  head:         string;
  /**
   * How the restored HEAD relates to the remote branch: `exact` (remote tip is the saved commit),
   * `advanced` (remote moved past the saved commit and contains it; checked out the newer tip),
   * or `diverged` (remote was rewritten; the saved commit is checked out and differs from the remote tip).
   */
  remoteRelation: 'exact' | 'advanced' | 'diverged';
  /** `bundle` when the repo came back from a saved local bundle instead of its remote. */
  source?:        'remote' | 'bundle';
}

/** One record repository's independent restore result, including failures. */
export interface WorkspaceRepoRestoreResult {
  relativePath: string;
  branch:       string;
  /** Saved SHA (WIP commit when present), not necessarily the checked-out remote tip. */
  sha:           string;
  status:        'restored' | 'failed';
  restoredHead?: string;
  remoteRelation?: RestoredRepo['remoteRelation'];
  source?:       RestoredRepo['source'];
  reason?:       string;
}

/** Work the receipt fallback could not bring back (it was never pushed). */
export interface LostWorkSummary {
  dirtyFiles:      number;
  unpushedCommits: number;
  /** Repos the fallback could not restore at all, with the reason. */
  skipped:         string[];
}

export type AgentWorkspaceRestoreOutcome =
  | { status: 'restored'; source: 'record' | 'receipt'; repos: RestoredRepo[]; repoResults: WorkspaceRepoRestoreResult[]; durationMs: number; lostWork?: LostWorkSummary; originalBranches?: Record<string, string>; extraPushedBranches?: string[]; savedStashEntries?: string[] }
  | { status: 'no-record'; durationMs: number }
  | { status: 'failed'; reason: string; durationMs: number; repoResults?: WorkspaceRepoRestoreResult[]; extraPushedBranches?: string[]; savedStashEntries?: string[] };

export interface AgentWorkspaceRestoreLogger {
  info(message: string): void;
  warn(message: string): void;
}
