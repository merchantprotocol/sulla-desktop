// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Small order statistics over latency/disk samples. */
export class SampleStats {
  readonly values: number[];

  constructor(values: number[]) {
    this.values = values.filter(value => Number.isFinite(value)).sort((a, b) => a - b);
  }

  get count(): number { return this.values.length }
  get min(): number | null { return this.values[0] ?? null }
  get max(): number | null { return this.values.at(-1) ?? null }
  get median(): number | null { return this.percentile(0.5) }
  get p95(): number | null { return this.percentile(0.95) }

  percentile(p: number): number | null {
    if (!this.values.length) return null;
    return this.values[Math.min(this.values.length - 1, Math.max(0, Math.ceil(p * this.values.length) - 1))];
  }

  summary(): { count: number; min: number | null; median: number | null; p95: number | null; max: number | null } {
    return { count: this.count, min: this.min, median: this.median, p95: this.p95, max: this.max };
  }
}

/** Monotonic wall clock in ms; injectable so phases can be timed consistently. */
export class HarnessClock {
  now(): number { return performance.now() }
  epochNow(): number { return Date.now() }
  /** Waits without a busy loop (a timer, not a sleep process). */
  pause(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)) }
}
