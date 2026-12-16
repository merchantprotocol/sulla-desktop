/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import type { AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import { AgentStateSnapshotRevisionOrder } from '@pkg/services/agentState/AgentStateSnapshotRevisionOrder';

/**
 * The line between history and news for one chat's transient streams
 * (composer status floats and worker-chart blinks).
 *
 * The first real agent-state snapshot a chat reads, and the snapshot taken
 * after the machine wakes, are baselines: everything they already contain is
 * history. History stays available to the detail views but never animates.
 * Only events whose source time is strictly after the baseline may surface.
 */
export class TransientEventBaseline {
  /** Largest source-clock lag tolerated for a delta first seen after the baseline. */
  static readonly clockSkewToleranceMs = 30_000;

  private baselineAt = Number.POSITIVE_INFINITY;
  private baselineSnapshot: AgentStateSnapshot | null = null;

  public constructor(private readonly skewToleranceMs = TransientEventBaseline.clockSkewToleranceMs) {}

  get established(): boolean {
    return this.baselineSnapshot !== null;
  }

  /** Source time of the current baseline (ms), or +Infinity before one exists. */
  get at(): number {
    return this.baselineAt;
  }

  /** The placeholder a client holds before its first load is not a baseline. */
  isPlaceholder(snapshot: AgentStateSnapshot): boolean {
    return snapshot.version < 0;
  }

  /**
   * Records `snapshot` as history. The baseline only moves forward. `floorAt`
   * lets a wake mark everything before the wake itself as history, even when
   * the snapshot in hand was generated before the machine slept.
   */
  establish(snapshot: AgentStateSnapshot, fallbackAt: number, floorAt = Number.NEGATIVE_INFINITY): void {
    if (this.isPlaceholder(snapshot)) return;
    if (this.baselineSnapshot && AgentStateSnapshotRevisionOrder.compare(snapshot, this.baselineSnapshot) < 0) return;
    const parsed = Date.parse(snapshot.generatedAt);
    const at = Math.max(Number.isFinite(parsed) ? parsed : fallbackAt, floorAt);
    this.baselineAt = this.established ? Math.max(this.baselineAt, at) : at;
    this.baselineSnapshot = snapshot;
  }

  /** True when `snapshot` is part of the baseline, so its contents must be read silently. */
  covers(snapshot: AgentStateSnapshot): boolean {
    if (!this.baselineSnapshot) return !this.isPlaceholder(snapshot);
    return AgentStateSnapshotRevisionOrder.compare(snapshot, this.baselineSnapshot) <= 0;
  }

  /** Rows that already existed when their source was first read pass only when strictly newer. */
  admitsBacklog(observedAt: number): boolean {
    return this.established && Number.isFinite(observedAt) && observedAt > this.baselineAt;
  }

  /** Deltas seen after the baseline pass unless their source time predates it beyond clock skew. */
  admitsLive(observedAt: number): boolean {
    if (!this.established || !Number.isFinite(observedAt)) return true;
    return observedAt > this.baselineAt - this.skewToleranceMs;
  }

  reset(): void {
    this.baselineAt = Number.POSITIVE_INFINITY;
    this.baselineSnapshot = null;
  }
}
