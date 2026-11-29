/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */

/**
 * The time boundary of one live status-line subscription.
 *
 * Status sources stamp events with the clock of whoever produced them (the
 * agent in the VM, the backend message id, or the renderer). Two rules keep the
 * line honest without trusting those clocks too much:
 *
 * - Backlog: rows that already existed when a source was first read (the first
 *   snapshot, the first transcript page, the first history read, or a row that
 *   just became visible) pass only when their own source time is strictly after
 *   the subscription. Missing timestamps count as old.
 * - Live: deltas first seen after the subscription are news by construction, so
 *   they pass unless their source time is far older than the subscription. The
 *   tolerance absorbs a source clock that runs behind the renderer clock.
 */
export class StatusSubscriptionWindow {
  /** Largest source-clock lag tolerated for a delta received after subscribing. */
  static readonly clockSkewToleranceMs = 30_000;

  private subscribedAt = Number.POSITIVE_INFINITY;

  public constructor(
    private readonly now: () => number = Date.now,
    private readonly skewToleranceMs = StatusSubscriptionWindow.clockSkewToleranceMs,
  ) {}

  get isOpen(): boolean {
    return Number.isFinite(this.subscribedAt);
  }

  /** The oldest source time a live delta may carry. */
  get liveBoundary(): number {
    return this.subscribedAt - this.skewToleranceMs;
  }

  open(): void {
    this.subscribedAt = this.now();
  }

  close(): void {
    this.subscribedAt = Number.POSITIVE_INFINITY;
  }

  acceptsBacklog(observedAt: number): boolean {
    return this.isOpen && Number.isFinite(observedAt) && observedAt > this.subscribedAt;
  }

  acceptsLive(observedAt: number): boolean {
    if (!this.isOpen) return false;
    return !Number.isFinite(observedAt) || observedAt > this.liveBoundary;
  }
}
