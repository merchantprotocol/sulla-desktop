// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

type AdmissionSnapshot = { allowance: number | null; running: number };
type WaitingTask = {
  resolve: (release: () => void) => void;
  reject: (error: Error) => void;
  snapshot: () => Promise<AdmissionSnapshot>;
  onGranted?: () => void;
  signal?: AbortSignal;
  abort?: () => void;
};

export interface BudgetWorkerReservation {
  /** Run a resource-free wait with this task out of the active FIFO budget. */
  waitWithoutReservation<T>(wait: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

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
  private active = 0;
  private yielded = 0;
  private waiting: WaitingTask[] = [];
  private draining = false;
  private drainRequested = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  get queued(): number { return this.waiting.length; }
  get running(): number { return this.active; }
  /** Running rows temporarily excluded while their task waits without a budget reservation. */
  get yieldedReservations(): number { return this.yielded; }

  async run<T>(snapshot: () => Promise<AdmissionSnapshot>, operation: (reservation: BudgetWorkerReservation) => Promise<T>): Promise<T> {
    let release = await this.acquire(snapshot);
    const reservation: BudgetWorkerReservation = {
      waitWithoutReservation: async<TWait>(wait: () => Promise<TWait>, signal?: AbortSignal): Promise<TWait> => {
        if (signal?.aborted) throw BudgetWorkerAdmission.abortError();
        this.yielded++;
        release();
        let stillYielded = true;
        try {
          const result = await wait();
          if (signal?.aborted) throw BudgetWorkerAdmission.abortError();
          release = await this.acquire(snapshot, signal, () => {
            // Flip the persisted-running-row exclusion atomically with taking
            // the active slot, before this drain snapshots its next FIFO head.
            this.yielded--;
            stillYielded = false;
          });
          return result;
        } finally {
          if (stillYielded) this.yielded--;
        }
      },
    };
    try { return await operation(reservation); } finally { release(); }
  }

  /** Call on every task settlement, including tasks started outside this gate. */
  async slotMayHaveFreed(): Promise<void> { await this.drain(); }

  private async acquire(snapshot: () => Promise<AdmissionSnapshot>, signal?: AbortSignal, onGranted?: () => void): Promise<() => void> {
    if (signal?.aborted) throw BudgetWorkerAdmission.abortError();
    return new Promise((resolve, reject) => {
      const task: WaitingTask = { resolve, reject, snapshot, onGranted, signal };
      if (signal) {
        task.abort = () => {
          const index = this.waiting.indexOf(task);
          if (index >= 0) this.waiting.splice(index, 1);
          signal.removeEventListener('abort', task.abort!);
          task.reject(BudgetWorkerAdmission.abortError());
          if (!this.waiting.length && this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
          }
          void this.drain();
        };
        signal.addEventListener('abort', task.abort, { once: true });
        if (signal.aborted) { task.abort(); return }
      }
      this.waiting.push(task);
      void this.drain();
    });
  }

  private releaseHandle(): () => void {
    let released = false;
    return () => { if (released) return; released = true; this.active--; void this.drain(); };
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
      try { state = await first.snapshot(); } catch { state = { allowance: null, running: 0 }; }
      // The queue head may have been aborted while its snapshot was in flight.
      if (this.waiting[0] !== first) continue;
      const limit = state.allowance == null ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(state.allowance));
      if (this.active + Math.max(0, state.running) >= limit) {
        this.scheduleRetry();
        return;
      }
      this.waiting.shift();
      if (first.signal && first.abort) first.signal.removeEventListener('abort', first.abort);
      first.onGranted?.();
      this.active++;
      first.resolve(this.releaseHandle());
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

  private static abortError(): Error {
    const error = new Error('Budget worker admission was aborted.');
    error.name = 'AbortError';
    return error;
  }
}

export const budgetWorkerAdmission = new BudgetWorkerAdmission();
