// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

/** Storage settings (C7) that drive the container lifecycle on each pass. */
export interface AgentContainerLifecycleSettings {
  enabled: boolean;
  /**
   * C2': how long any non-running agent container (parked, finished, stopped or
   * failed) stays idle before it is removed; also the reopen window that keeps
   * a container reusable. Default 24 h.
   */
  idleRetentionMs: number;
  lowDiskTriggerFreeBytes: number;
  lowDiskTargetFreeBytes: number;
  /**
   * S7: the storage-maintenance scheduler measured the 95% pressure tier. Enters
   * low-disk mode even when free space is still above lowDiskTriggerFreeBytes;
   * reclaim still stops once free space is over lowDiskTargetFreeBytes.
   */
  pressureLowDisk?: boolean;
}

export type AgentContainerLifecycleMode = 'timer' | 'low-disk';

/** Why a container is idle; all states share the one idle retention. */
export type AgentContainerLifecycleState = 'parked' | 'finished' | 'stopped' | 'failed';

/** Why a pass removes a container: its idle state on the timer path, or low disk (C4'). */
export type AgentContainerRemovalReason = AgentContainerLifecycleState | 'low-disk';

export type AgentContainerLifecycleDecision =
  | { action: 'keep'; reason: string; jobId?: string; taskIndex?: number }
  | {
    action: 'remove';
    state: AgentContainerLifecycleState;
    reason: AgentContainerRemovalReason;
    /** When the container went idle (Docker FinishedAt): the oldest goes first. */
    idleSinceMs: number;
    jobId: string;
    taskIndex: number;
  };

/** Minimal local port for AgentDependencyReclaimer (deps + build output only, never source). */
export interface AgentContainerDependencyReclaimTarget {
  containerId: string;
  containerName: string;
  persistenceHash: string | null;
}

export interface AgentContainerDependencyReclaimResult {
  bytesFreed: number;
  removedPaths: string[];
  skippedReason?: string;
}

export interface AgentContainerDependencyReclaimerPort {
  reclaim(target: AgentContainerDependencyReclaimTarget): Promise<AgentContainerDependencyReclaimResult>;
}

/** A container the pass decided to remove, with its decision. */
export interface AgentContainerLifecycleCandidate {
  container: AgentContainerInventoryItem;
  decision: Extract<AgentContainerLifecycleDecision, { action: 'remove' }>;
}

export type AgentContainerRemovalOutcome =
  | { status: 'removed'; sizeRwBytes: number | null }
  | { status: 'skipped'; reason: string };
