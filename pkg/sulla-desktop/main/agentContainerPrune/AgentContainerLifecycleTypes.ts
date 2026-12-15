// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { SavedWorkspaceReason } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveTypes';

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

/** Storage settings (C7) that drive the save-then-remove lifecycle on each pass. */
export interface AgentContainerLifecycleSettings {
  enabled: boolean;
  parkedSaveAfterMs: number;
  /** Finished-task retention (C4); also the reopen window that keeps a container reusable. */
  finishedRetentionMs: number;
  stoppedRemoveMs: number;
  lowDiskTriggerFreeBytes: number;
  lowDiskTargetFreeBytes: number;
}

export type AgentContainerLifecycleMode = 'timer' | 'low-disk';

/** Which timer made a container removable. */
export type AgentContainerLifecycleState = 'parked' | 'finished' | 'stopped' | 'failed';

export type AgentContainerLifecycleDecision =
  | { action: 'keep'; reason: string; jobId?: string; taskIndex?: number }
  | {
    action: 'save-and-remove';
    state: AgentContainerLifecycleState;
    reason: SavedWorkspaceReason;
    /** When the container went idle (Docker FinishedAt): the oldest goes first. */
    idleSinceMs: number;
    jobId: string;
    taskIndex: number;
  };

/** Minimal local port for Story A's AgentDependencyReclaimer (deps + build output only, never source). */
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

/** A container the pass decided to save and remove, with its decision. */
export interface AgentContainerLifecycleCandidate {
  container: AgentContainerInventoryItem;
  decision: Extract<AgentContainerLifecycleDecision, { action: 'save-and-remove' }>;
}

export type AgentContainerRemovalOutcome =
  | { status: 'removed'; saved: 'pushed' | 'bundled'; sizeRwBytes: number | null; savedAtMs: number }
  | { status: 'skipped'; reason: string };
