// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  SavedWorkspaceLookup as RestoreSavedWorkspaceLookup,
  SavedWorkspaceRecord as RestoreSavedWorkspaceRecord,
  SavedWorkspaceRepo as RestoreSavedWorkspaceRepo,
} from '@pkg/agent/services/AgentWorkspaceRestoreTypes';

/** Why a workspace was saved before Sulla removed its container and checkout (Story C's union). */
export type SavedWorkspaceReason = RestoreSavedWorkspaceRecord['reason'];

/** One repo pushed and verified on its remote, plus any other saved local refs. */
export interface SavedWorkspacePushedBranch {
  /** Ref actually pushed and verified on the remote. */
  branch: string;
  /** Local branch name; `stash` identifies a saved refs/stash commit. */
  originalBranch: string;
  /** Commit id verified at `branch`. */
  head: string;
  kind: 'branch' | 'stash';
}

export interface SavedWorkspaceRepo extends RestoreSavedWorkspaceRepo {
  /** Other local branch and stash refs pushed in addition to the workspace HEAD. */
  additionalBranches?: SavedWorkspacePushedBranch[];
}

/** Hard cap for one repo's git bundle; a bigger one keeps the container instead. */
export const AGENT_WORKSPACE_BUNDLE_MAX_BYTES = 500 * 1024 * 1024;

/**
 * A repo whose push was impossible, kept as a verified git bundle (every local
 * branch plus the WIP commit) in durable Mac storage next to the record.
 */
export interface SavedWorkspaceBundle {
  /** Repo path relative to the workspace root (`.` for the root itself). */
  relativePath: string;
  /** Credential-free origin URL; absent when the repo had no origin. */
  remoteUrl?: string;
  /** Branch the WIP commit has inside the bundle (`sulla/wip/<tag>-<ts>-head`). */
  branch: string;
  /** HEAD at bundle time (the WIP commit when one was made). */
  head: string;
  wipCommit?: string;
  originalBranch?: string;
  /** Absolute Mac path: userData/agent-workspace-save-records/<hash>/<slug>.bundle. */
  path: string;
  bytes: number;
  sha256: string;
  /** Why the push was impossible. */
  pushFailure: string;
}

/**
 * Durable proof written BEFORE a workspace is removed. Story C's record plus
 * optional `bundles`, so it stays assignable to C's SavedWorkspaceRecord.
 */
export interface SavedWorkspaceRecord extends RestoreSavedWorkspaceRecord {
  repos: SavedWorkspaceRepo[];
  bundles?: SavedWorkspaceBundle[];
}

/** Read side consumed by wake recovery: Story C's port. */
export type SavedWorkspaceLookup = RestoreSavedWorkspaceLookup;

/** Write side used by the prune pass. */
export interface SavedWorkspaceRecordWriter {
  write(record: SavedWorkspaceRecord): Promise<void>;
}

/** A stopped agent container whose writable-layer checkout should be saved. */
export interface AgentWorkspaceSaveTarget {
  containerId: string;
  containerName: string;
  persistenceHash: string;
}

/** Copy-free git facts for one repo, read before any save attempt. */
export interface AgentWorkspaceSaveRepoState {
  relativePath: string;
  branch: string | null;
  head: string | null;
  dirtyFiles: number;
  unpushedCommits: number;
}

/** A file deliberately left out of the WIP commit (secret-like, ignored or oversized). */
export interface AgentWorkspaceExcludedFile {
  /** Repo path relative to the workspace root. */
  relativePath: string;
  /** File path relative to the repo. */
  file: string;
  reason: string;
}

export type AgentWorkspaceSaveOutcome =
  | {
    ok: true;
    repos: SavedWorkspaceRepo[];
    states: AgentWorkspaceSaveRepoState[];
    bundles?: SavedWorkspaceBundle[];
    /** Files not saved; a removal caller must fail closed when any are present. */
    excluded?: AgentWorkspaceExcludedFile[];
  }
  | { ok: false; reason: string; states: AgentWorkspaceSaveRepoState[] };

/** Saves every repo in a container checkout to its own remote branch and verifies it. */
export interface AgentWorkspaceSaveOptions {
  /**
   * Stopped/failed (and finished under disk pressure) only: when a push is
   * impossible, keep the repo as a verified bundle instead of failing. Never
   * set for parked containers.
   */
  bundleOnPushFailure?: boolean;
  /**
   * A secret-like, ignored or oversized path that the WIP commit leaves out
   * counts as unsaved work, so the save fails before pushing and the container
   * is kept.
   */
  failOnExcludedFiles?: boolean;
}

/** Saves every repo in a container checkout to its own remote branch (or a bundle) and verifies it. */
export interface AgentWorkspaceSaverPort {
  save(target: AgentWorkspaceSaveTarget, options?: AgentWorkspaceSaveOptions): Promise<AgentWorkspaceSaveOutcome>;
}

/** A bundle the VM script wrote and verified in its staging directory. */
export interface AgentWorkspaceStagedBundle {
  guestPath: string;
  bytes: number;
  sha256: string;
}

/** Moves a staged bundle into durable Mac storage next to the record. */
export interface AgentWorkspaceBundleArchivePort {
  /** Resolves the final Mac path; rejects (leaving nothing behind) when the copy is incomplete or over the cap. */
  archive(persistenceHash: string, staged: AgentWorkspaceStagedBundle): Promise<string>;
}
