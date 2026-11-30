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

  open(_options: { holdSeconds: number; body: Record<string, unknown> }): { done: Promise<StreamCallOutcome>; abort(): void } {
    this.opened++;
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    const id = `synthetic-${this.opened}`;
    const failed = this.opened % 4 === 0;
    let finish!: (outcome: StreamCallOutcome) => void;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<StreamCallOutcome>(resolve => {
      finish = outcome => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.active--;
        resolve(outcome);
      };
      timer = setTimeout(() => finish({ id, elapsedMs: 20, status: failed ? 503 : 200, canceled: false, failed, receivedBytes: 32 }), 20);
    });
    return {
      done,
      abort: () => finish({ id, elapsedMs: null, status: null, canceled: true, failed: false, receivedBytes: 0 }),
    };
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

class StalledThroughputClient implements ThroughputClient {
  active = 0;
  opened = 0;
  aborts = 0;
  peak = 0;

  open(_options: { holdSeconds: number; body: Record<string, unknown> }): { done: Promise<StreamCallOutcome>; abort(): void } {
    this.opened++;
    this.active++;
    this.peak = Math.max(this.peak, this.active);
    let settle!: (outcome: StreamCallOutcome) => void;
    const done = new Promise<StreamCallOutcome>(resolve => { settle = resolve; });
    return {
      done,
      abort: () => {
        this.aborts++;
        this.active--;
        settle({ id: `stalled-${this.opened}`, elapsedMs: null, status: null, canceled: true, failed: false, receivedBytes: 0 });
      },
    };
  }
}

class StalledThroughputUpstream implements ThroughputUpstream {
  constructor(private readonly client: StalledThroughputClient) {}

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

  it('aborts stalled streams at the window deadline and waits for them to settle before snapshotting', async() => {
    // risk: resource cleanup — a stalled stream must not keep the sustained run or its upstream active past the deadline.
    const client = new StalledThroughputClient();
    const upstream = new StalledThroughputUpstream(client);
    const runner = new SustainedThroughputRunner(
      client,
      upstream,
      { throughputConcurrency: 2, throughputWindowSeconds: 0.05 },
    );

    const result = await runner.run({ model: 'synthetic-model' });

    expect(client.opened).toBe(2);
    expect(client.aborts).toBe(2);
    expect(client.active).toBe(0);
    expect(result.peakConcurrentInFlightRequests).toBe(2);
  }, 1_000);
});
