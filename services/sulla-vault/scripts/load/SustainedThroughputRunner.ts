// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { performance } from 'node:perf_hooks';

import { LoadReport } from './Report.js';
import type { StreamCallOutcome } from './ProviderCliStreamClient.js';

export interface ThroughputClient {
  open(options: { holdSeconds: number; body: Record<string, unknown> }): ThroughputCall;
}

export interface ThroughputCall {
  done: Promise<StreamCallOutcome>;
  abort(): void;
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
  private static readonly CANCELLATION_SETTLE_TIMEOUT_MS = 5_000;

  constructor(
    private readonly client: ThroughputClient,
    private readonly upstream: ThroughputUpstream,
    private readonly options: SustainedThroughputOptions,
    private readonly now: () => number = () => performance.now(),
  ) {}

  async run(body: Record<string, unknown>): Promise<SustainedThroughputSummary> {
    this.upstream.reset();
    const startedAt = this.now();
    const windowMs = this.options.throughputWindowSeconds * 1_000;
    const deadline = startedAt + windowMs;
    let completedWithinWindow = 0;
    let failedWithinWindow = 0;
    const headerLatencies: number[] = [];
    const activeCalls = new Set<ThroughputCall>();
    let stopped = false;
    let cleanupPromise: Promise<void> | undefined;
    const cancelAndDrain = (): Promise<void> => {
      if (cleanupPromise) return cleanupPromise;
      stopped = true;
      const calls = Array.from(activeCalls);
      for (const call of calls) {
        try { call.abort(); } catch { /* Continue aborting peers; the owner closes the client on failure. */ }
      }
      cleanupPromise = this.waitForCallsToSettle(calls);
      return cleanupPromise;
    };
    const worker = async(): Promise<void> => {
      while (!stopped && this.now() < deadline) {
        const call = this.client.open({ holdSeconds: 1, body });
        activeCalls.add(call);
        try {
          const outcome = await call.done;
          const completedAt = this.now();
          if (completedAt > deadline) continue;
          if (outcome.status === 200 && !outcome.failed && !outcome.canceled) completedWithinWindow++;
          else failedWithinWindow++;
          if (outcome.elapsedMs !== null) headerLatencies.push(outcome.elapsedMs);
        } finally {
          activeCalls.delete(call);
        }
      }
    };
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadlineReached = new Promise<void>((resolveDeadline, rejectDeadline) => {
      deadlineTimer = setTimeout(() => {
        void cancelAndDrain().then(resolveDeadline, rejectDeadline);
      }, windowMs);
    });
    const workers = Promise.all(Array.from({ length: this.options.throughputConcurrency }, () => worker()));
    try {
      const finish = await Promise.race([
        workers.then(() => 'workers' as const),
        deadlineReached.then(() => 'deadline' as const),
      ]);
      if (finish === 'deadline') await workers;
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      await cancelAndDrain();
    }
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

  private async waitForCallsToSettle(calls: readonly ThroughputCall[]): Promise<void> {
    if (calls.length === 0) return;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const settled = Promise.allSettled(calls.map(call => call.done)).then(() => undefined);
    const cleanupDeadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Sustained throughput streams did not settle after cancellation')), SustainedThroughputRunner.CANCELLATION_SETTLE_TIMEOUT_MS);
    });
    try {
      await Promise.race([settled, cleanupDeadline]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
