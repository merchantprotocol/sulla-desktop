// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

/** Storage settings (C7) that drive the container lifecycle on each pass. */
export interface AgentContainerLifecycleSettings {
  enabled: boolean;
  /**
   * C2': generic idle/reopen window for legacy states. Terminal states use
   * terminalGraceMs/recoveryGraceMs; all nonterminal/parked states are kept.
   * Default 24 h.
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
  /**
   * How long a container of a cleanly completed job stays after it exits
   * before the timer removes it. Absent = the 6 h terminal default.
   */
  terminalGraceMs?: number;
  /**
   * How long a container of a terminal failed/stopped task stays after it exits.
   * Blocked/lost and all other nonterminal states are kept indefinitely. Absent = 6 h.
   */
  recoveryGraceMs?: number;
  /** Under disk pressure, terminal containers must still have been stopped for this long. */
  lowDiskGraceMs?: number;
  /**
   * Legacy persisted setting; supersession does not override the terminal-state gate.
   */
  supersededGraceMs?: number;
  /**
   * VM data-disk used percentage that also enters low-disk mode (and that the
   * pass must get back under). Absent = only the free-bytes trigger applies.
   */
  lowDiskTriggerUsedPercent?: number;
}

export type AgentContainerLifecycleMode = 'timer' | 'low-disk';

/**
 * Why a container is idle. `superseded` means a newer generation of the same
 * job/thread exists, so this one can never be resumed again.
 */
export type AgentContainerLifecycleState = 'parked' | 'finished' | 'stopped' | 'failed' | 'superseded';

/** Pass-level facts about a container that need the whole inventory to decide. */
export interface AgentContainerLifecycleContext {
  /** Name of the newer running/exited generation that replaced this container, if any. */
  supersededBy?: string;
}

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
  /** Safe pressure-only cleanup of the Yarn download cache in a parked or terminal live container. */
  reclaimYarnCache?(target: AgentContainerDependencyReclaimTarget): Promise<AgentContainerDependencyReclaimResult>;
}

/** A container the pass decided to remove, with its decision. */
export interface AgentContainerLifecycleCandidate {
  container: AgentContainerInventoryItem;
  decision: Extract<AgentContainerLifecycleDecision, { action: 'remove' }>;
}

export type AgentContainerRemovalOutcome =
  | { status: 'removed'; sizeRwBytes: number | null; backupPath?: string }
  | { status: 'skipped'; reason: string };
