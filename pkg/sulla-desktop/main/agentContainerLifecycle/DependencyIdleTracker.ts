// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * C1 idle evidence that the filesystem cannot carry: the last time a pass saw an install/test/build
 * process running in a container. Tool runs are not durably recorded per container (ToolStepRecorder
 * is in-memory per run), so the disk evidence (heavy-dir/marker/lockfile mtimes, judged inside the
 * reclaim script) is combined with this: a container seen busy is not reclaimed until `depsIdleMs`
 * after the busy sighting, even if its process wrote nothing the script can date.
 */
export class DependencyIdleTracker {
  private readonly lastBusyAt = new Map<string, number>();

  markBusy(containerId: string, atMs: number): void {
    this.lastBusyAt.set(containerId, Math.max(atMs, this.lastBusyAt.get(containerId) ?? 0));
  }

  /** True while a busy sighting is newer than the idle cutoff. */
  busySince(containerId: string, cutoffMs: number): boolean {
    return (this.lastBusyAt.get(containerId) ?? 0) > cutoffMs;
  }

  /** Forgets containers that no longer exist so the map cannot grow without bound. */
  retainOnly(containerIds: Iterable<string>): void {
    const keep = new Set(containerIds);
    for (const id of [...this.lastBusyAt.keys()]) if (!keep.has(id)) this.lastBusyAt.delete(id);
  }
}
