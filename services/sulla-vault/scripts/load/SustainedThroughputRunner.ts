// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { performance } from 'node:perf_hooks';

import { LoadReport } from './Report.js';
import type { StreamCallOutcome } from './ProviderCliStreamClient.js';

export interface ThroughputClient {
  open(options: { holdSeconds: number; body: Record<string, unknown> }): { done: Promise<StreamCallOutcome> };
}

export interface ThroughputUpstream {
  reset(): void;
  snapshot(): { maxConcurrentStreams: number };
}

export interface SustainedThroughputOptions {
  throughputConcurrency: number;
  throughputWindowSeconds: number;
}

export interface SustainedThroughputSummary {
  fixedConcurrency: number;
  requestedWindowSeconds: number;
  completedWithinWindow: number;
  failedWithinWindow: number;
  peakConcurrentInFlightRequests: number;
  requestsPerSecond: number;
  responseHeaders: ReturnType<typeof LoadReport.latency>;
}

/** Measures a fixed-worker request rate separately from the long-stream concurrency wave. */
export class SustainedThroughputRunner {
  constructor(
    private readonly client: ThroughputClient,
    private readonly upstream: ThroughputUpstream,
    private readonly options: SustainedThroughputOptions,
    private readonly now: () => number = () => performance.now(),
  ) {}

  async run(body: Record<string, unknown>): Promise<SustainedThroughputSummary> {
    this.upstream.reset();
    const startedAt = this.now();
    const deadline = startedAt + this.options.throughputWindowSeconds * 1_000;
    let completedWithinWindow = 0;
    let failedWithinWindow = 0;
    const headerLatencies: number[] = [];
    const worker = async(): Promise<void> => {
      while (this.now() < deadline) {
        const call = this.client.open({ holdSeconds: 1, body });
        const outcome = await call.done;
        const completedAt = this.now();
        if (completedAt > deadline) continue;
        if (outcome.status === 200 && !outcome.failed && !outcome.canceled) completedWithinWindow++;
        else failedWithinWindow++;
        if (outcome.elapsedMs !== null) headerLatencies.push(outcome.elapsedMs);
      }
    };
    await Promise.all(Array.from({ length: this.options.throughputConcurrency }, () => worker()));
    const metrics = this.upstream.snapshot();
    return {
      fixedConcurrency: this.options.throughputConcurrency,
      requestedWindowSeconds: this.options.throughputWindowSeconds,
      completedWithinWindow,
      failedWithinWindow,
      peakConcurrentInFlightRequests: metrics.maxConcurrentStreams,
      requestsPerSecond: LoadReport.round(completedWithinWindow / this.options.throughputWindowSeconds),
      responseHeaders: LoadReport.latency(headerLatencies),
    };
  }
}
