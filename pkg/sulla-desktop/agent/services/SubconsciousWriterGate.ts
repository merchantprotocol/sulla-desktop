// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// SubconsciousWriterGate.ts
//
// Process-wide concurrency gate for post-turn subconscious work: the v7 memory
// sequence (elephant draft -> goldfish -> elephant final). Every completed conversation (chat, mobile-relay, Heartbeat, PM
// automation) funnels through the same backend process, so without a gate a
// burst of conversations finishing together fires an unbounded number of
// background LLM calls and starves the primary turn's own model call.
//
// The gate bounds three things:
//   - how many tasks run at once (maxConcurrent),
//   - how many may wait (maxQueue): when full, the OLDEST waiter is dropped,
//   - how long a task may wait (maxWaitMs): a waiter older than that expires.
// A dropped or expired task rejects with WriterGateRejectedError so the caller
// can log it. The v7 memory scheduler only advances a conversation's
// "remembered through" mark on success, so the next turn's run widens its
// window and re-covers what a dropped task would have read.

export type WriterGateRejection = 'dropped' | 'expired';

export class WriterGateRejectedError extends Error {
  constructor(readonly reason: WriterGateRejection, readonly waitedMs: number) {
    super(`subconscious writer gate ${ reason } a queued task after ${ waitedMs }ms`);
    this.name = 'WriterGateRejectedError';
  }
}

export interface SubconsciousWriterGateOptions {
  maxConcurrent?: number;
  maxQueue?:      number;
  maxWaitMs?:     number;
  now?:           () => number;
}

export type WriterGatePriority = 'high' | 'normal';

export interface WriterGateRunOptions {
  priority?: WriterGatePriority;
}

interface Waiter {
  enqueuedAt: number;
  priority:   WriterGatePriority;
  start:      () => void;
  reject:     (error: WriterGateRejectedError) => void;
}

export class SubconsciousWriterGate {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private readonly maxWaitMs: number;
  private readonly now: () => number;
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(options: SubconsciousWriterGateOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 3);
    this.maxQueue = Math.max(0, options.maxQueue ?? 32);
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? 10 * 60_000);
    this.now = options.now ?? Date.now;
  }

  /** Runs `task` once a slot is free; rejects if it is dropped or expires while queued. */
  async run<T>(task: () => Promise<T>, options: WriterGateRunOptions = {}): Promise<T> {
    await this.acquire(options.priority ?? 'normal');
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  snapshot(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiters.length };
  }

  private acquire(priority: WriterGatePriority): Promise<void> {
    this.expireStale();
    if (this.active < this.maxConcurrent) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      if (this.waiters.length >= this.maxQueue) {
        // Evict the oldest normal-priority waiter first so high-priority
        // callers (hourly Dreamer) aren't displaced by per-turn writer bursts.
        // If only high-priority waiters are queued, reject a normal newcomer rather than evicting high-priority work.
        const evictIndex = this.waiters.findIndex(w => w.priority === 'normal');
        if (evictIndex >= 0) {
          const [evicted] = this.waiters.splice(evictIndex, 1);
          evicted.reject(new WriterGateRejectedError('dropped', this.now() - evicted.enqueuedAt));
        } else if (priority === 'normal') {
          return reject(new WriterGateRejectedError('dropped', 0));
        } else {
          const [evicted] = this.waiters.splice(0, 1);
          if (evicted) evicted.reject(new WriterGateRejectedError('dropped', this.now() - evicted.enqueuedAt));
          else return reject(new WriterGateRejectedError('dropped', 0));
        }
      }
      const waiter: Waiter = {
        enqueuedAt: this.now(),
        priority,
        start:      () => { this.active++; resolve() },
        reject,
      };
      if (priority === 'high') {
        const firstNormal = this.waiters.findIndex(w => w.priority === 'normal');
        if (firstNormal >= 0) this.waiters.splice(firstNormal, 0, waiter);
        else this.waiters.push(waiter);
      } else {
        this.waiters.push(waiter);
      }
    });
  }

  private release(): void {
    this.active--;
    this.expireStale();
    const next = this.waiters.shift();
    if (next) next.start();
  }

  private expireStale(): void {
    const now = this.now();
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      if (now - this.waiters[i].enqueuedAt > this.maxWaitMs) {
        const [stale] = this.waiters.splice(i, 1);
        stale.reject(new WriterGateRejectedError('expired', now - stale.enqueuedAt));
      }
    }
  }
}

/** The one process-wide gate shared by every post-turn subconscious writer. */
export const subconsciousWriterGate = new SubconsciousWriterGate();

/** Runs `run` through the process-wide gate. */
export function runThroughWriterGate<T>(run: () => Promise<T>, options?: WriterGateRunOptions): Promise<T> {
  return subconsciousWriterGate.run(run, options);
}
