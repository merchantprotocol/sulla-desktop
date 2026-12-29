// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type AgentContainerPruneTrigger = 'timer' | 'pressure' | 'manual';
export type AgentContainerPrunePath = 'timer' | 'pressure';
export type AgentContainerRecoveryBackupFailureCode =
  | 'headroom'
  | 'copy-cap'
  | 'bundle-create'
  | 'bundle-verify'
  | 'diff'
  | 'ls-files'
  | 'status'
  | 'timeout'
  | 'unknown';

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
  /** Exact State.FinishedAt string so remove races compare the inspected run, not rounded milliseconds. */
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

/**
 * Evidence for a top-level chat container (no delegated-job row of its own): whether its thread
 * still owns a nonterminal delegated job. A failed lookup is `{ status: 'unknown' }`, never this.
 */
export interface AgentContainerChatLifecycleEvidence {
  status: 'chat-lifecycle';
  threadActive: boolean;
}

/**
 * The container's chat or job is live by the runtime signals epic B uses (AgentContainerOwnerLivenessGuard).
 * Every policy keeps it, on every path, whatever its durable status or age says (R0).
 */
export interface AgentContainerOwnerLiveEvidence {
  status: 'owner-live';
  reason: string;
}

export type AgentContainerPruneEvidence = AgentContainerJobState | AgentContainerChatLifecycleEvidence | AgentContainerOwnerLiveEvidence;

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
  /** Why the lifecycle removed it (terminal finished/stopped/failed or low-disk); absent on legacy removals. */
  reason?: string;
  /** Retained bundle + dirty-file backup, when the container had unsafe Git state. */
  backupPath?: string;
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
  /**
   * Receipt schema version. Only WORKSPACE_GIT_STATE_RECEIPT_VERSION receipts are trusted as clean
   * proof; older ones are read (so proven unpushed work still keeps a container) but never trusted.
   */
  version: number;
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

/** Cheap per-directory facts gathered by one guest listing. */
export interface AgentWorkspaceDirectoryListing extends AgentWorkspaceGitStateReading {
  hash: string;
  /** Newest mtime of the directory and its direct children; the remover re-checks the full tree. */
  newestShallowMtimeMs: number | null;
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
