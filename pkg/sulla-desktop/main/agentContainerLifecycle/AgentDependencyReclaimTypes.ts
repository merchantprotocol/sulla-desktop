// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Where a dependency reclaim runs.
 * - `container`: a RUNNING agent container; the script runs inside it via `docker exec`, so the
 *   busy guard sees the container's own processes and the container's git is used.
 * - `directory`: a VM workspace directory of a STOPPED container (or a bare workspace); there is
 *   no process inside to be busy, and the caller guarantees no running container mounts it.
 */
export type DependencyReclaimTarget =
  | { kind: 'container'; containerName: string; workspaceRoot: string; label?: string }
  | { kind: 'directory'; directory: string; label?: string };

export type DependencyReclaimSkipReason =
  /** An install/test/build process is running in the container. */
  | 'busy'
  /** A heavy dir was written after the idle cutoff (C1). */
  | 'recent-activity'
  /** settings.agentLifecycleEnabled is off. */
  | 'disabled'
  /** The workspace is missing or the target is not reclaimable. */
  | 'unavailable'
  /** The probe failed; nothing is assumed deleted beyond removedPaths. */
  | 'error';

export interface DependencyReclaimSkippedPath {
  path:   string;
  reason: string;
}

export interface DependencyReclaimResult {
  bytesFreed:       number;
  removedPaths:     string[];
  skippedReason?:   DependencyReclaimSkipReason;
  /** Heavy dirs that were found but kept (not ignored, tracked files, inside a repo without git, ...). */
  skippedPaths?:    DependencyReclaimSkippedPath[];
  /** Newest write seen in any heavy dir, epoch ms; undefined when there were none. */
  newestActivityMs?: number;
  /** Busy process lines seen inside the container (pid + command), for the log. */
  busyProcesses?:   string[];
  error?:           string;
}

export interface DependencyReclaimOptions {
  /**
   * C1: only reclaim when no heavy dir was written after this epoch-ms instant. Omitted for the
   * immediate park/close reclaim, which only respects the busy guard.
   */
  idleCutoffMs?: number;
  /**
   * Hard time budget for this run, ms. The in-container script is also bounded by it (`timeout`),
   * so a caller that stops waiting at its budget never leaves the script deleting afterwards.
   * Capped by the reclaimer's own timeout.
   */
  budgetMs?: number;
}

/** The low-disk (C6) prune step calls reclaim through this interface. */
export interface DependencyReclaimer {
  reclaim(target: DependencyReclaimTarget, options?: DependencyReclaimOptions): Promise<DependencyReclaimResult>;
  /** Pressure-only, in-container removal of Yarn's disposable tarball download cache. */
  reclaimYarnCache?(target: DependencyReclaimTarget): Promise<DependencyReclaimResult>;
}

/** Runs one command inside a running agent container and returns stdout. */
export interface DependencyReclaimContainerExecPort {
  exec(containerName: string, args: string[], timeoutMs: number): Promise<string>;
}

/** Runs one command directly on the Sulla VM and returns stdout. */
export interface DependencyReclaimGuestCommandPort {
  run(args: string[], timeoutMs: number): Promise<string>;
}

export interface DependencyReclaimLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface DependencyReclaimClock {
  now(): number;
}
