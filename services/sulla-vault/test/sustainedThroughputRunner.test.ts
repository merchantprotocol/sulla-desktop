// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { SustainedThroughputRunner, type ThroughputClient, type ThroughputUpstream } from '../scripts/load/SustainedThroughputRunner.js';
import type { StreamCallOutcome } from '../scripts/load/ProviderCliStreamClient.js';

class SyntheticThroughputClient implements ThroughputClient {
  active = 0;
  peak = 0;
  opened = 0;

  open(): { done: Promise<StreamCallOutcome> } {
    this.opened++;
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    const id = `synthetic-${this.opened}`;
    const failed = this.opened % 4 === 0;
    const done = new Promise<StreamCallOutcome>(resolve => {
      setTimeout(() => {
        this.active--;
        resolve({ id, elapsedMs: 20, status: failed ? 503 : 200, canceled: false, failed, receivedBytes: 32 });
      }, 20);
    });
    return { done };
  }
}

class SyntheticThroughputUpstream implements ThroughputUpstream {
  constructor(private readonly client: SyntheticThroughputClient) {}

  reset(): void {
    if (this.client.active !== 0) throw new Error('Cannot reset while synthetic requests are in flight');
    this.client.peak = 0;
  }

  snapshot(): { maxConcurrentStreams: number } { return { maxConcurrentStreams: this.client.peak }; }
}

describe('SustainedThroughputRunner', () => {
  it('reports request rate and fixed in-flight concurrency separately from the 300-wide stream wave', async() => {
    // risk: load measurement — the sustained rate must be measured by a fixed worker pool, not conflated with the burst peak.
    const client = new SyntheticThroughputClient();
    const runner = new SustainedThroughputRunner(
      client,
      new SyntheticThroughputUpstream(client),
      { throughputConcurrency: 3, throughputWindowSeconds: 1 },
    );

    const result = await runner.run({ model: 'synthetic-model' });

    expect(result.fixedConcurrency).toBe(3);
    expect(result.requestedWindowSeconds).toBe(1);
    expect(result.peakConcurrentInFlightRequests).toBe(3);
    expect(result.completedWithinWindow).toBeGreaterThan(0);
    expect(result.failedWithinWindow).toBeGreaterThan(0);
    expect(result.requestsPerSecond).toBe(result.completedWithinWindow);
    expect(client.active).toBe(0);
    expect(client.opened).toBeGreaterThanOrEqual(result.completedWithinWindow);
  }, 5_000);
});
