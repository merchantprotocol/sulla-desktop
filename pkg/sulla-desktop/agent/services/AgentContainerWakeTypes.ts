// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shared main-process per-persistence-hash gate (AgentWorkspaceRemovalGate
 * implements it). The prune pass holds it across re-check -> docker rm and the
 * workspace sweep across re-check -> rename; a launch holds it from inventory
 * through container start, so neither ever sees the other's half-finished state.
 */
export interface AgentWorkspaceRemovalGatePort {
  runExclusive<T>(persistenceHash: string, fn: () => Promise<T>): Promise<T>;
  isHeld(persistenceHash: string): boolean;
}

export type ContainerStopReason = 'park' | 'close' | 'idle' | 'stop';

/** Optional hook the launcher calls just before it records git state and stops a container (deps reclaim implements it). */
export interface ContainerBeforeStopHook {
  beforeStop(ctx: { containerName: string; persistenceHash: string; reason: ContainerStopReason }): Promise<void>;
}
