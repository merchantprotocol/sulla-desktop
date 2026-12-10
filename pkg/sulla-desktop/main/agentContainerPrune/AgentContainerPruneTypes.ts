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
  sizeRwBytes: number | null;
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
}

export interface AgentContainerPruneStatus {
  config: {
    retentionMs: number;
    thresholdPercent: number;
  };
  lastResult?: AgentContainerPruneLastResult;
}
