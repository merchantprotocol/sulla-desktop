// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface AdmissionLimitSnapshot { key: string; allowance: number | null; running: number }
export interface AdmissionSnapshot { key?: string; allowance: number | null; running: number; limits?: AdmissionLimitSnapshot[] }
export interface AdmissionLease { release(): void; reacquire(): Promise<void> }
type WaitingTask = {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  snapshot: () => Promise<AdmissionSnapshot>;
  signal?: AbortSignal;
  abort?: () => void;
  priority: number;
  failClosedOnError: boolean;
};

/** Count hidden running tasks, excluding managers that currently own child jobs. */
export function countBudgetWorkers(jobs: Array<{ jobId: string; visibility?: string; parentJobId?: string | null; parentTaskIndex?: number | null; tasks: Array<{ status: string }> }>): number {
  return jobs.filter(job => job.visibility !== 'tab').reduce((total, job) => {
    const parentIndexes = new Set(jobs.filter(child => child.parentJobId === job.jobId)
      .map(child => child.parentTaskIndex).filter((index): index is number => index !== null && index !== undefined));
    const hasUnindexedChild = jobs.some(child => child.parentJobId === job.jobId && (child.parentTaskIndex === null || child.parentTaskIndex === undefined));
    const running = job.tasks.reduce((count, task, index) => {
      if (task.status !== 'running') return count;
      // Legacy child rows may omit the parent index; conservatively treat all
      // running tasks in that parent job as orchestration rather than workers.
      return hasUnindexedChild || parentIndexes.has(index) ? count : count + 1;
    }, 0);
    return total + running;
  }, 0);
}

/** FIFO admission gate; queued tasks are never rejected or preempted. */
export class BudgetWorkerAdmission {
  private readonly active = new Map<string, number>();
  private waiting: WaitingTask[] = [];
  private draining = false;
  private drainRequested = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  get queued(): number { return this.waiting.length; }
  get running(): number { return this.active.get('workers') ?? 0; }
  reserved(key: string): number { return this.active.get(key) ?? 0; }

  async run<T>(snapshot: () => Promise<AdmissionSnapshot>, operation: (lease: AdmissionLease) => Promise<T>, signal?: AbortSignal, priority = 0, failClosedOnError = false): Promise<T> {
    let release: (() => void) | undefined = await this.acquire(snapshot, signal, priority, failClosedOnError);
    const lease: AdmissionLease = {
      release: () => { release?.(); release = undefined; },
      reacquire: async() => { if (!release) release = await this.acquire(snapshot, signal, priority, failClosedOnError); },
    };
    try { return await operation(lease); } finally { lease.release(); }
  }

  /** Call on every task settlement, including tasks started outside this gate. */
  async slotMayHaveFreed(): Promise<void> { await this.drain(); }

  private async acquire(snapshot: () => Promise<AdmissionSnapshot>, signal?: AbortSignal, priority = 0, failClosedOnError = false): Promise<() => void> {
    if (signal?.aborted) throw Object.assign(new Error('Agent task was stopped while queued.'), { name: 'AbortError' });
    return new Promise((resolve, reject) => {
      const waiter: WaitingTask = { resolve, reject, snapshot, signal, priority, failClosedOnError };
      if (signal) {
        waiter.abort = () => {
          const index = this.waiting.indexOf(waiter);
          if (index >= 0) this.waiting.splice(index, 1);
          signal.removeEventListener('abort', waiter.abort!);
          reject(Object.assign(new Error('Agent task was stopped while queued.'), { name: 'AbortError' }));
          void this.drain();
        };
        signal.addEventListener('abort', waiter.abort, { once: true });
      }
      const beforeLowerPriority = this.waiting.findIndex(queued => queued.priority < priority);
      if (beforeLowerPriority < 0) this.waiting.push(waiter);
      else this.waiting.splice(beforeLowerPriority, 0, waiter);
      void this.drain();
    });
  }

  private releaseHandle(keys: string[]): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of keys) this.active.set(key, Math.max(0, (this.active.get(key) ?? 0) - 1));
      void this.drain();
    };
  }

  private async drain(): Promise<void> {
    if (this.draining) { this.drainRequested = true; return; }
    this.draining = true;
    try {
    // Reserve one slot before awaiting filesystem/database reads so concurrent
    // drain triggers cannot over-admit the same FIFO head.
    while (this.waiting.length) {
      const first = this.waiting[0];
      let state: AdmissionSnapshot;
      try { state = await first.snapshot(); } catch {
        state = first.failClosedOnError
          ? { allowance: 0, running: 0, limits: [{ key: 'workers', allowance: 0, running: 0 }] }
          : { allowance: null, running: 0 };
      }
      if (this.waiting[0] !== first || first.signal?.aborted) continue;
      const limits = state.limits?.length ? state.limits : [{ key: state.key ?? 'workers', allowance: state.allowance, running: state.running }];
      const blocked = limits.some(limit => {
        const reserved = this.active.get(limit.key) ?? 0;
        const allowance = limit.allowance == null ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(limit.allowance));
        return Math.max(reserved, Math.max(0, limit.running)) >= allowance;
      });
      if (blocked) {
        this.scheduleRetry();
        return;
      }
      this.waiting.shift();
      const keys = [...new Set(limits.map(limit => limit.key))];
      for (const key of keys) this.active.set(key, (this.active.get(key) ?? 0) + 1);
      if (first.abort) first.signal?.removeEventListener('abort', first.abort);
      first.resolve(this.releaseHandle(keys));
    }
    } finally {
      this.draining = false;
      if (this.drainRequested) { this.drainRequested = false; void this.drain(); }
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.waiting.length === 0) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.drain();
    }, 1000);
    // A queued task should not keep an otherwise idle app process alive.
    (this.retryTimer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  }
}

export const budgetWorkerAdmission = new BudgetWorkerAdmission();
