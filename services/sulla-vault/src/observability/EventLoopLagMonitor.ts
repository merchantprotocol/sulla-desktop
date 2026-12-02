// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface EventLoopLagSnapshot {
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
}

/** Shared, bounded-cost event-loop delay histogram for admission and VaultVitals. */
export class EventLoopLagMonitor {
  private readonly histogram = monitorEventLoopDelay({ resolution: 20 });
  private enabled = false;

  start(): this {
    if (!this.enabled) {
      this.histogram.enable();
      this.enabled = true;
    }
    return this;
  }

  stop(): void {
    if (!this.enabled) return;
    this.histogram.disable();
    this.enabled = false;
  }

  p99Ms(): number {
    return this.toMilliseconds(this.histogram.percentile(99));
  }

  snapshotAndReset(): EventLoopLagSnapshot {
    const snapshot = {
      p50Ms: this.toMilliseconds(this.histogram.percentile(50)),
      p99Ms: this.p99Ms(),
      maxMs: this.toMilliseconds(this.histogram.max),
    };
    this.histogram.reset();
    return snapshot;
  }

  private toMilliseconds(nanoseconds: number): number {
    return Math.round((nanoseconds / 1_000_000) * 1000) / 1000;
  }
}
