// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type AgentContainerPruneTrigger = 'timer' | 'pressure' | 'manual';
export type AgentContainerPrunePath = 'timer' | 'pressure';

export interface DiskUsageReading {
  usedPercent: number;
  totalBytes: number;
  freeBytes: number;
}

export type DiskUsageProbeOutcome =
  | { ok: true; reading: DiskUsageReading }
  | { ok: false; error: string };

export interface DiskUsageSnapshot {
  vmData: DiskUsageProbeOutcome;
  dockerRoot: DiskUsageProbeOutcome;
  macData: DiskUsageProbeOutcome;
  simulated?: boolean;
  simulatedUsagePercent?: number;
}

export interface AgentContainerInventoryItem {
  id: string;
  name: string;
  labels: Record<string, string>;
  running: boolean;
  status: string;
  /** State.FinishedAt, or Created for a never-started `created` container. */
  finishedAtMs: number | null;
  createdAtMs: number | null;
  startedAt: string | null;
  /** Exact State.FinishedAt string so save/remove races compare the inspected run, not rounded milliseconds. */
  finishedAt?: string | null;
  sizeRwBytes: number | null;
  /** Absolute bind-mount sources; optional so legacy fixtures stay valid. */
  mountSources?: string[];
  /** Conversation workspace hash from com.sulla.persistence-hash, or a /conversations/<hash>/ mount. */
  persistenceHash?: string | null;
}

export type AgentContainerJobState =
  | { status: 'found'; jobStatus: string; taskStatus: string }
  | { status: 'missing-job' }
  | { status: 'unknown' };

/** Docker-only evidence for chat containers, which have no durable delegated-job row. */
export interface AgentContainerChatLifecycleEvidence {
  status: 'chat-lifecycle';
}

export type AgentContainerPruneEvidence = AgentContainerJobState | AgentContainerChatLifecycleEvidence;

export interface AgentContainerPruneDecision {
  eligible: boolean;
  reason: string;
  finishedAtMs?: number;
  jobId?: string;
  taskIndex?: number;
}

export interface RemovedAgentContainer {
  id: string;
  name: string;
  jobId: string;
  taskIndex?: number;
  finishedAt: string;
  sizeRwBytes: number | null;
  /** Why the lifecycle removed it (parked/finished/stopped/failed/low-disk); absent on legacy removals. */
  reason?: string;
}

export interface AgentContainerPruneLastResult {
  trigger: AgentContainerPruneTrigger;
  path: AgentContainerPrunePath;
  status: 'completed' | 'skipped-concurrent' | 'failed';
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  before: DiskUsageSnapshot;
  after: DiskUsageSnapshot;
  removed: RemovedAgentContainer[];
  planned: RemovedAgentContainer[];
  sizeRwBytes: number;
  vmDiskBytesFreed: number;
  macDiskBytesFreed: number;
  /** Accounting total is the SizeRw estimate plus the measured VM df delta. */
  totalBytesFreed: number;
  estimatedBytesFreed: number;
  skippedCounts: Record<string, number>;
  activeContainerCount: number;
  simulatedUsagePercent?: number;
  message?: string;
  /** Conversation-workspace sweep that ran inside the same single-flight pass. */
  workspaces?: AgentWorkspaceSweepReceipt;
}

export interface AgentContainerPruneStatus {
  config: {
    retentionMs: number;
    thresholdPercent: number;
  };
  lastResult?: AgentContainerPruneLastResult;
}

/** Shared S1/S2 contract: <conversations>/<hash>/.workspace-git-state.json written at task close. */
export interface AgentWorkspaceGitStateRepo {
  path: string;
  branch: string | null;
  head: string | null;
  dirtyFiles: number;
  unpushedCommits: number;
  upstream: string | null;
}

export interface AgentWorkspaceGitState {
  version: 1;
  checkedAt: number;
  containerName: string;
  jobId: string | null;
  taskIndex: number | null;
  /** `conversation` for tab/chat-owned workspaces; null on receipts written before the field existed. */
  persistenceKind: 'delegated' | 'conversation' | null;
  repos: AgentWorkspaceGitStateRepo[];
  error: string | null;
}

/** A git-state receipt read from the guest; gitState is null when missing or unreadable. */
export interface AgentWorkspaceGitStateReading {
  gitState: AgentWorkspaceGitState | null;
  gitStateError?: string;
}

/** One entry of a workspace directory, relative to `<conversations root>/<hash>`. */
export interface AgentWorkspaceShallowEntry {
  path: string;
  directory: boolean;
}

/** Cheap per-directory facts gathered by one guest listing. */
export interface AgentWorkspaceDirectoryListing extends AgentWorkspaceGitStateReading {
  hash: string;
  /** Newest mtime of the directory and its direct children; the remover re-checks the full tree. */
  newestShallowMtimeMs: number | null;
  /**
   * Newest mtime of the direct children only, excluding the git-state receipt, its temp-rename
   * siblings and the directory itself (writing the receipt bumps those after its checkedAt). Used
   * only by the legacy receipt save proof; missing or null keeps the workspace.
   */
  newestShallowContentMtimeMs?: number | null;
  /**
   * Direct children (minus the receipt, its temp files and removal trash) plus the children of
   * `home/` and `workspace/`. Used only by the legacy receipt save proof; missing or null keeps it.
   */
  shallowEntries?: AgentWorkspaceShallowEntry[] | null;
  legacyRepoPresent: boolean;
  /** Symlinked, non-directory or cross-device entry: never removed. */
  unsafe: boolean;
}

/** Any guest container (agent or not) as evidence that a workspace hash is still referenced. */
export interface AgentWorkspaceContainerReference {
  id: string;
  name: string;
  labels: Record<string, string>;
  mountSources: string[];
  persistenceHash: string | null;
}

export interface AgentWorkspaceDelegatedTask {
  jobId: string;
  taskIndex: number;
  jobStatus: string;
  taskStatus: string;
  finishedAtMs: number | null;
  visibility: string | null;
}

/** Durable thread row used to map hidden delegated threads to their workspace hash. */
export interface AgentWorkspaceTaskThreadRow extends AgentWorkspaceDelegatedTask {
  threadId: string;
}

export type AgentWorkspaceOwner =
  | { kind: 'delegated'; tasks: AgentWorkspaceDelegatedTask[] }
  | { kind: 'delegated-missing-job'; jobId: string; taskIndex?: number }
  | { kind: 'conversation' }
  | { kind: 'unknown' }
  | { kind: 'lookup-failed' };

export interface AgentWorkspaceCandidate {
  hash: string;
  owner: AgentWorkspaceOwner;
  referencedByContainer: boolean;
  newestMtimeMs: number | null;
  legacyRepoPresent: boolean;
  unsafe: boolean;
}

export interface AgentWorkspaceRetentionDecision {
  remove: boolean;
  reason: string;
  /** The guest refuses removal when anything in the tree changed after this instant. */
  notModifiedAfterMs?: number;
  jobId?: string;
  taskIndex?: number;
}

export interface AgentWorkspaceRemovalRequest {
  hash: string;
  notModifiedAfterMs: number;
}

export interface AgentWorkspaceRemovalResult extends AgentWorkspaceGitStateReading {
  hash: string;
  removed: boolean;
  skippedReason: string | null;
  bytes: number;
}

export type AgentWorkspaceGitStateVerdict = 'clean' | 'unpushed' | 'unknown';

export interface RemovedAgentWorkspace {
  hash: string;
  jobId?: string;
  taskIndex?: number;
  bytes: number;
  gitState: AgentWorkspaceGitStateVerdict;
}

export interface AgentWorkspaceSweepReceipt {
  status: 'completed' | 'failed';
  dryRun: boolean;
  removed: RemovedAgentWorkspace[];
  planned: RemovedAgentWorkspace[];
  skippedCounts: Record<string, number>;
  totalBytes: number;
  warnings: string[];
  message?: string;
}
