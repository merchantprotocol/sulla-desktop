// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';

export interface ProviderResolutionStepTiming {
  step: string;
  durationMs: number;
}

export interface ProviderResolutionTimingContext {
  timer: ProviderResolutionStepTimer;
  signal?: AbortSignal;
  /** Explicit nesting keeps concurrent sibling reads comparable. */
  depth?: number;
}

/** Per-turn step timings; no timing state is shared between concurrent turns. */
export class ProviderResolutionStepTimer {
  private readonly active = new Map<number, { step: string | (() => string); startedAt: number; depth: number }>();
  private slowestInnerCompleted?: { step: string; durationMs: number; depth: number };
  private slowestStageCompleted?: { step: string; durationMs: number; depth: number };
  private nextId = 0;

  constructor(
    private readonly threadId: string,
    private readonly now: () => number = () => performance.now(),
    private readonly warn: (line: string) => void = line => console.warn(line),
    private readonly slowThresholdMs = 2_000,
  ) {}

  start(step: string | (() => string), signal?: AbortSignal, depth = 0): () => ProviderResolutionStepTiming {
    const id = ++this.nextId;
    const span = { step, startedAt: this.now(), depth };
    this.active.set(id, span);
    let stopped = false;
    const stop = (): ProviderResolutionStepTiming => {
      if (stopped) return { step: this.name(span.step), durationMs: 0 };
      stopped = true;
      signal?.removeEventListener('abort', onAbort);
      const durationMs = Math.max(0, this.now() - span.startedAt);
      const timing = { step: this.name(span.step), durationMs };
      this.active.delete(id);
      const prior = span.depth > 0 ? this.slowestInnerCompleted : this.slowestStageCompleted;
      if (!prior || durationMs > prior.durationMs) {
        const completed = { ...timing, depth: span.depth };
        if (span.depth > 0) this.slowestInnerCompleted = completed;
        else this.slowestStageCompleted = completed;
      }
      if (durationMs > this.slowThresholdMs) {
        const thread = this.threadId.replace(/[\r\n\s]+/g, '_').slice(0, 128) || 'unknown';
        this.warn(`[ProviderResolutionTiming] slow step=${ timing.step } durationMs=${ Math.round(durationMs) } thread=${ thread }`);
      }
      return timing;
    };
    const onAbort = () => stop();
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', onAbort, { once: true });
    return stop;
  }

  async measure<T>(step: string, work: () => Promise<T>, signal?: AbortSignal, depth = 0): Promise<T> {
    const stop = this.start(step, signal, depth);
    try {
      if (signal?.aborted) throw signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' });
      return await work();
    } finally {
      stop();
    }
  }

  /** Clears samples from the preceding attempt/stage so an error explains its own cause. */
  reset(): void {
    this.slowestInnerCompleted = undefined;
    this.slowestStageCompleted = undefined;
  }

  slowest(): ProviderResolutionStepTiming | undefined {
    const now = this.now();
    const active = [...this.active.values()].map(span => ({
        step: this.name(span.step), durationMs: Math.max(0, now - span.startedAt), depth: span.depth,
      }));
    const inner = [
      ...(this.slowestInnerCompleted ? [this.slowestInnerCompleted] : []),
      ...active.filter(span => span.depth > 0),
    ];
    const spans = inner.length ? inner : [
      ...(this.slowestStageCompleted ? [this.slowestStageCompleted] : []),
      ...active,
    ];
    if (!spans.length) return undefined;
    const slowest = spans.reduce((best, current) => current.durationMs > best.durationMs ? current : best);
    return { step: slowest.step, durationMs: Math.round(slowest.durationMs) };
  }

  private name(step: string | (() => string)): string {
    return typeof step === 'function' ? step() : step;
  }
}
