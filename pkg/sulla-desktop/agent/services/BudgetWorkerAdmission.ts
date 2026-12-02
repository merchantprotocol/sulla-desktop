// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentTaskQueueOrder, type QueuedAgentTaskIdentity } from '../app/ValueObjects/AgentTaskQueueOrder';

export interface AdmissionLimitSnapshot { key: string; allowance: number | null; running: number }
export interface AdmissionSnapshot { key?: string; allowance: number | null; running: number; limits?: AdmissionLimitSnapshot[]; queuePosition?: number }
export interface AdmissionLease {
  release(): void;
  reacquire(priority?: number): Promise<void>;
  setWaitHooks(hooks: { park(): Promise<void>; resume(): Promise<void> }): void;
  waitWhileReleased<T>(operation: () => Promise<T>, childCount: number): Promise<T>;
}
type WaitingTask = {
  resolve: (release: AdmissionRelease) => void;
  reject: (error: Error) => void;
  snapshot: () => Promise<AdmissionSnapshot>;
  signal?: AbortSignal;
  abort?: () => void;
  priority: number;
  failClosedOnError: boolean;
  queueOrder?: QueuedAgentTaskIdentity;
  eligible: boolean;
};
type AdmissionRelease = (() => void) & { keys: string[] };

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

/** Durable-order admission gate; queued tasks are never rejected or preempted. */
export class BudgetWorkerAdmission {
  private readonly active = new Map<string, number>();
  private readonly suspended = new Map<string, number>();
  private readonly ownerLeases = new Map<string, AdmissionLease>();
  private readonly waitingSyncParents = new Map<string, { remaining: number; activate: () => void }>();
  private waiting: WaitingTask[] = [];
  private draining = false;
  private drainRequested = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  constructor(private readonly queueOrder = new AgentTaskQueueOrder()) {}
  get queued(): number { return this.waiting.length; }
  get running(): number { return this.active.get('workers') ?? 0; }
  reserved(key: string): number { return this.active.get(key) ?? 0; }

  async run<T>(
    snapshot: () => Promise<AdmissionSnapshot>,
    operation: (lease: AdmissionLease) => Promise<T>,
    signal?: AbortSignal,
    failClosedOnError = false,
    ownerKey?: string,
    order?: QueuedAgentTaskIdentity,
    parentWaitOwnerKey?: string,
  ): Promise<T> {
    let release: AdmissionRelease | undefined;
    try {
      release = await this.acquire(snapshot, signal, 0, failClosedOnError, order);
    } catch (error) {
      if (parentWaitOwnerKey) this.childTaskFinished(parentWaitOwnerKey);
      throw error;
    }
    let waitHooks: { park(): Promise<void>; resume(): Promise<void> } | undefined;
    const lease: AdmissionLease = {
      release: () => { release?.(); release = undefined; },
      reacquire: async(priority = 0) => { if (!release) release = await this.acquire(snapshot, signal, priority, failClosedOnError, order); },
      setWaitHooks: hooks => { waitHooks = hooks; },
      waitWhileReleased: async<TValue>(wait: () => Promise<TValue>, childCount: number) => {
        if (!release) return wait();
        // Close an idle parent container before advertising its lease as free.
        await waitHooks?.park();
        const suspendedKeys = release.keys;
        this.adjustSuspended(suspendedKeys, 1);
        release();
        release = undefined;
        let resolveEligibility!: () => void;
        let markEligible!: () => void;
        const eligibleAfter = new Promise<void>(resolve => { resolveEligibility = resolve; });
        const activate = () => { markEligible?.(); resolveEligibility(); };
        const waiting = this.acquire(snapshot, signal, 1, failClosedOnError, order, eligibleAfter, setEligible => { markEligible = setEligible; });
        if (ownerKey && childCount > 0) this.waitingSyncParents.set(ownerKey, { remaining: childCount, activate });
        void waiting.catch(() => {}); // Rejection is observed when the suspended parent resumes.
        const waitingOperation = Promise.resolve().then(wait);
        // If some child never acquired a lease (for example, it was stopped while queued),
        // operation settlement is the authoritative fallback that makes resumption eligible.
        void waitingOperation.then(activate, activate);
        try { return await waitingOperation; }
        finally {
          if (ownerKey) this.waitingSyncParents.delete(ownerKey);
          try { release = await waiting; }
          finally { this.adjustSuspended(suspendedKeys, -1); }
          await waitHooks?.resume();
        }
      },
    };
    if (ownerKey) this.ownerLeases.set(ownerKey, lease);
    try { return await operation(lease); } finally {
      if (parentWaitOwnerKey) this.childTaskFinished(parentWaitOwnerKey);
      lease.release();
      if (ownerKey && this.ownerLeases.get(ownerKey) === lease) this.ownerLeases.delete(ownerKey);
    }
  }

  /** Keep the parent live but uncounted while a synchronous child batch settles. */
  async waitWhileOwnerReleased<T>(ownerKey: string | undefined, operation: () => Promise<T>, childCount: number): Promise<T> {
    const lease = ownerKey ? this.ownerLeases.get(ownerKey) : undefined;
    return lease ? lease.waitWhileReleased(operation, childCount) : operation();
  }

  private childTaskFinished(ownerKey: string): void {
    const waiting = this.waitingSyncParents.get(ownerKey);
    if (!waiting) return;
    waiting.remaining = Math.max(0, waiting.remaining - 1);
    if (waiting.remaining === 0) {
      waiting.activate();
      this.waitingSyncParents.delete(ownerKey);
    }
  }

  private adjustSuspended(keys: string[], delta: number): void {
    for (const key of keys) this.suspended.set(key, Math.max(0, (this.suspended.get(key) ?? 0) + delta));
  }

  /** Call on every task settlement, including tasks started outside this gate. */
  async slotMayHaveFreed(): Promise<void> { await this.drain(); }

  private async acquire(
    snapshot: () => Promise<AdmissionSnapshot>,
    signal?: AbortSignal,
    priority = 0,
    failClosedOnError = false,
    queueOrder?: QueuedAgentTaskIdentity,
    eligibleAfter?: Promise<unknown>,
    onWaiterCreated?: (markEligible: () => void) => void,
  ): Promise<AdmissionRelease> {
    if (signal?.aborted) throw Object.assign(new Error('Agent task was stopped while queued.'), { name: 'AbortError' });
    return new Promise((resolve, reject) => {
      const waiter: WaitingTask = { resolve, reject, snapshot, signal, priority, failClosedOnError, queueOrder, eligible: !eligibleAfter };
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
      const markEligible = () => {
        if (waiter.eligible) return;
        waiter.eligible = true;
        void this.drain();
      };
      onWaiterCreated?.(markEligible);
      const insertionIndex = this.waiting.findIndex(queued => queued.priority < priority
        || (queued.priority === priority && queueOrder && queued.queueOrder
          && this.queueOrder.compare(queueOrder, queued.queueOrder) < 0));
      if (insertionIndex < 0) this.waiting.push(waiter);
      else this.waiting.splice(insertionIndex, 0, waiter);
      if (eligibleAfter) void eligibleAfter.then(markEligible, markEligible);
      void this.drain();
    });
  }

  private releaseHandle(keys: string[]): AdmissionRelease {
    let released = false;
    const release = (() => {
      if (released) return;
      released = true;
      for (const key of keys) this.active.set(key, Math.max(0, (this.active.get(key) ?? 0) - 1));
      void this.drain();
    }) as AdmissionRelease;
    release.keys = keys;
    return release;
  }

  private async drain(): Promise<void> {
    if (this.draining) { this.drainRequested = true; return; }
    this.draining = true;
    try {
    // Reserve one slot before awaiting filesystem/database reads so concurrent
    // drain triggers cannot over-admit the same FIFO head.
    while (this.waiting.length) {
      const first = this.waiting.find(waiter => waiter.eligible);
      if (!first) return;
      let state: AdmissionSnapshot;
      try { state = await first.snapshot(); } catch {
        state = first.failClosedOnError
          ? { allowance: 0, running: 0, limits: [{ key: 'workers', allowance: 0, running: 0 }] }
          : { allowance: null, running: 0 };
      }
      if (!this.waiting.includes(first) || !first.eligible || this.waiting.find(waiter => waiter.eligible) !== first || first.signal?.aborted) continue;
      // Queued tasks may reach this process-local gate in a different order than
      // their persisted rows. Only the current durable head may start.
      if (state.queuePosition !== undefined && state.queuePosition !== 1) {
        this.scheduleRetry();
        return;
      }
      const limits = state.limits?.length ? state.limits : [{ key: state.key ?? 'workers', allowance: state.allowance, running: state.running }];
      const blocked = limits.some(limit => {
        const reserved = this.active.get(limit.key) ?? 0;
        const allowance = limit.allowance == null ? Number.MAX_SAFE_INTEGER : Math.max(0, Math.floor(limit.allowance));
        const externalRunning = Math.max(0, limit.running - (this.suspended.get(limit.key) ?? 0));
        return Math.max(reserved, externalRunning) >= allowance;
      });
      if (blocked) {
        this.scheduleRetry();
        return;
      }
      this.waiting.splice(this.waiting.indexOf(first), 1);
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
