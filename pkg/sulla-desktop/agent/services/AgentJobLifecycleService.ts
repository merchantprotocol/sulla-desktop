// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ReturnedTaskSettlement } from './ReturnedTaskSettlement';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { deliverJobCompletion, returnedJobResult } from '../tools/agents/jobDelivery';
import { completeJob, getJob, parkJobTask, recordTaskCompletionOnce, resumeParkedJob } from '../tools/agents/jobRegistry';

interface ParkedWaiter { resolve: () => void; }
export interface ChildDependencyCounter { openChildrenForThread(threadId: string): Promise<number>; }

/** Waits between settle retries; injected so tests can run without real timers. */
export interface SettleRetryDelay { wait(ms: number): Promise<void>; }

/** setTimeout, unref'd so a pending retry never keeps the process alive. */
export class TimerSettleRetryDelay implements SettleRetryDelay {
  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const handle = setTimeout(resolve, ms);
      (handle as { unref?: () => void }).unref?.();
    });
  }
}

/** Owns the running -> parked -> running lifecycle for hidden delegated managers. */
export class AgentJobLifecycleService {
  private readonly waiters = new Map<string, ParkedWaiter>();
  private readonly pendingWakes = new Map<string, number>();
  private readonly dormantWakeTurns = new Set<string>();
  private static readonly PENDING_WAKE_TTL_MS = 5 * 60_000;
  private static readonly MAX_PENDING_WAKES = 1_000;
  /** Settle attempts at the end of a dormant wake turn before the return is left to the startup sweep. */
  static readonly SETTLE_ATTEMPTS = 3;
  /** First retry delay; doubles per attempt. */
  static readonly SETTLE_BACKOFF_MS = 500;

  constructor(
    private readonly children: ChildDependencyCounter,
    private readonly parkTask: (jobId: string, taskIndex: number, waitingOnChildren: number) => Promise<unknown>,
    private readonly resumeTask: (jobId: string, taskIndex: number) => Promise<unknown>,
    private readonly settleReturn: (jobId: string, taskIndex: number) => Promise<boolean> = () => Promise.resolve(false),
    private readonly settleDelay: SettleRetryDelay = new TimerSettleRetryDelay(),
  ) {}

  openChildren(threadId: string): Promise<number> {
    return this.children.openChildrenForThread(threadId);
  }

  async parkWhenWaiting(jobId: string, taskIndex: number, threadId: string): Promise<boolean> {
    const openChildren = await this.openChildren(threadId);
    if (openChildren === 0) return false;
    await this.parkTask(jobId, taskIndex, openChildren);
    return true;
  }

  /**
   * True while this exact process has a spawn_agent runner blocked in
   * waitForWake() for this thread — the manager is parked mid in-process
   * loop, not dormant. A completion/message for such a thread must be
   * injected into the live state and released with wake(), never re-entered
   * through a brand-new dispatchToAgent turn: that second, disconnected
   * execution would leave this exact Promise (and its own completeJob /
   * deliverJobCompletion once the loop returns) blocked forever.
   */
  hasLiveWaiter(threadId: string): boolean {
    return this.waiters.has(threadId);
  }

  isDormantWakeTurn(jobId: string, taskIndex: number): boolean {
    return this.dormantWakeTurns.has(`${ jobId }#${ taskIndex }`);
  }

  async waitForWake(threadId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    const queuedAt = this.pendingWakes.get(threadId);
    this.pendingWakes.delete(threadId);
    if (queuedAt && Date.now() - queuedAt <= AgentJobLifecycleService.PENDING_WAKE_TTL_MS) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        this.waiters.delete(threadId);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      this.waiters.set(threadId, { resolve: finish });
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  /** Returns true when a live parked runner accepted the wake. */
  wake(threadId: string): boolean {
    const waiter = this.waiters.get(threadId);
    if (!waiter) {
      const cutoff = Date.now() - AgentJobLifecycleService.PENDING_WAKE_TTL_MS;
      for (const [key, queuedAt] of this.pendingWakes) if (queuedAt < cutoff) this.pendingWakes.delete(key);
      if (this.pendingWakes.size >= AgentJobLifecycleService.MAX_PENDING_WAKES) this.pendingWakes.delete(this.pendingWakes.keys().next().value as string);
      this.pendingWakes.set(threadId, Date.now());
      return false;
    }
    waiter.resolve();
    return true;
  }

  async resume(jobId: string, taskIndex: number): Promise<void> {
    await this.resumeTask(jobId, taskIndex);
  }

  /**
   * A dormant parked job (no live waiter in this process — e.g. after a
   * restart) is truthfully 'running' for the duration of the dispatched
   * turn that wakes it. parkTask/resumeTask already guard on the job's
   * current status, so this is safe to call even if another path raced it.
   */
  async beginWakeTurn(jobId: string, taskIndex: number): Promise<void> {
    await this.resumeTask(jobId, taskIndex);
    this.dormantWakeTurns.add(`${ jobId }#${ taskIndex }`);
  }

  /** Re-park only if the woken turn ended without completing the job (still 'running'). */
  async endWakeTurn(jobId: string, taskIndex: number): Promise<void> {
    await this.parkTask(jobId, taskIndex, 0);
  }

  /**
   * End a dispatched wake turn of a dormant task (no spawn_agent runner owns
   * it any more). A return_result recorded during the turn is settled and
   * delivered here, because the runner that normally does so is gone;
   * re-parking it would strand the result on a task nothing will wake again.
   */
  async endDormantWakeTurn(jobId: string, taskIndex: number): Promise<void> {
    try {
      if (await this.settleWithRetry(jobId, taskIndex)) return;
      await this.parkTask(jobId, taskIndex, 0);
    } finally {
      this.dormantWakeTurns.delete(`${ jobId }#${ taskIndex }`);
    }
  }

  /**
   * settleReturn with a small bounded retry for transient failures. Safe to
   * repeat: settlement records the completion with a compare-and-set
   * (recordTaskCompletionOnce), so a retry after a partial attempt never
   * delivers twice. A false result (nothing returned) is final, not retried.
   */
  private async settleWithRetry(jobId: string, taskIndex: number): Promise<boolean> {
    for (let attempt = 1; attempt <= AgentJobLifecycleService.SETTLE_ATTEMPTS; attempt++) {
      try {
        return await this.settleReturn(jobId, taskIndex);
      } catch (error) {
        if (attempt === AgentJobLifecycleService.SETTLE_ATTEMPTS) {
          // Parked with its return still recorded; the startup sweep settles it.
          console.warn(`[AgentJobLifecycle] Failed to settle returned task ${ jobId }#${ taskIndex } after its wake turn (${ attempt } attempts):`, error);
          return false;
        }
        await this.settleDelay.wait(AgentJobLifecycleService.SETTLE_BACKOFF_MS * 2 ** (attempt - 1));
      }
    }

    return false;
  }
}

// Explicit types: these two singletons reference each other, which TypeScript
// cannot infer through.
export const returnedTaskSettlement: ReturnedTaskSettlement = new ReturnedTaskSettlement({
  getJob,
  liveJobs:             () => agentJobProvider.states.refreshLive(),
  resultFor:            returnedJobResult,
  recordTaskCompletionOnce,
  deliver:              deliverJobCompletion,
  completeJob,
  hasLiveRunner:        (threadId: string): boolean => agentJobLifecycle.hasLiveWaiter(threadId),
});

export const agentJobLifecycle: AgentJobLifecycleService = new AgentJobLifecycleService(
  agentJobProvider.jobs,
  parkJobTask,
  resumeParkedJob,
  (jobId: string, taskIndex: number): Promise<boolean> => returnedTaskSettlement.settle(jobId, taskIndex),
);
