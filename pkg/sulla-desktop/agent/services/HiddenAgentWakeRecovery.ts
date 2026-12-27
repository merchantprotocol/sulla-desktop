// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';
import { RecoveryScheduler, type RecoveryTask } from './RecoveryScheduler';

export interface HiddenWorkerGraphStore { get(threadId: string): { metadata: any } | undefined }
export interface ActiveAgentJobs { list(): Promise<AgentJob[]>; getJob(jobId: string): Promise<AgentJob | undefined> }
export type HiddenWorkerResumeResult = 'accepted' | 'deferred' | 'stale' | 'failed' | 'handed-off';
export type HiddenWorkerResume = (job: AgentJob, taskIndex: number, generation: number, threadId: string) => void | HiddenWorkerResumeResult | Promise<void | HiddenWorkerResumeResult>;

export interface PendingDecisionReader { hasPendingDecision(threadId: string): Promise<boolean> }

interface InterruptedHiddenTask { job: AgentJob; taskIndex: number; generation: number; threadId: string; recoveryRound: number; longTailRound?: number }

/** Exponential retry delays with a ceiling, so a long-deferred wake does not poll every second for hours. */
export class WakeRetryBackoff {
  constructor(
    private readonly initialMs = 1_000,
    private readonly maxMs = 60_000,
    private readonly factor = 2,
    /** Long-tail rounds after the scheduler's bounded retries; ~10 minutes at the 60s ceiling. */
    readonly maxLongTailRounds = 10,
  ) {}

  /** Delay before retry number `attempt` (0-based). */
  delayFor(attempt: number): number {
    return Math.min(this.maxMs, this.initialMs * this.factor ** Math.max(0, attempt));
  }
}

/** Marks and aborts only a live hidden task so its durable running row can be resumed on wake. */
export class HiddenAgentRunInterrupter {
  constructor(private readonly graphs: HiddenWorkerGraphStore) {}

  interrupt(jobId: string, taskIndex: number, threadId: string, generation: number): boolean {
    const metadata = this.graphs.get(threadId)?.metadata;
    const owner = metadata?.modelDecisionTask;
    if (metadata?.delegatedJobId !== jobId || metadata?.delegatedTaskIndex !== taskIndex || metadata.runtimeRunnerActive !== true ||
      owner?.jobId !== jobId || owner?.taskIndex !== taskIndex || owner?.threadId !== threadId || (owner.generation ?? 1) !== generation) return false;
    metadata.runtimeInterrupted = true;
    metadata.options?.abort?.abort('suspend-interrupt');
    return true;
  }
}

/** Snapshots running hidden tasks at suspend, interrupts their dead streams, then re-dispatches on wake. */
export class HiddenAgentWakeRecovery {
  private suspendedTasks?: Promise<InterruptedHiddenTask[]>;
  private readonly resumesByThread = new Map<string, { jobId: string; taskIndex: number; generation: number; promise: Promise<void> }>();
  /** Suspend round at which each task identity last got an accepted replacement run; older captures are already served. */
  private readonly acceptedAtRound = new Map<string, number>();
  private readonly awakeWaiters = new Set<() => void>();
  private awake = true;
  private suspendRound = 0;
  private readonly scheduler: RecoveryScheduler;
  private readonly backoff: WakeRetryBackoff;
  private resumeBarrier: Promise<void> = Promise.resolve();
  private readonly longTailTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor(
    private readonly jobs: ActiveAgentJobs,
    private readonly runs: HiddenAgentRunInterrupter,
    private readonly resumeTask: HiddenWorkerResume,
    private readonly decisions: PendingDecisionReader = { hasPendingDecision: async() => false },
    backoff: WakeRetryBackoff = new WakeRetryBackoff(),
    scheduler?: RecoveryScheduler,
    private readonly waitUntilReady?: () => Promise<void>,
  ) {
    this.backoff = backoff;
    this.scheduler = scheduler ?? new RecoveryScheduler({ initialDelayMs: backoff.delayFor(0), maxDelayMs: backoff.delayFor(6) });
  }

  /** A repeated suspend before resume keeps every task interrupted so far, not just the latest capture. */
  suspend(): void {
    this.awake = false;
    const earlier = this.suspendedTasks;
    // Capture runs while the VM/DB may already be pausing. A failed capture must never
    // poison resume(): chat continuations are scheduled regardless.
    const capture = this.captureInterruptedTasks(++this.suspendRound).catch((error): InterruptedHiddenTask[] => {
      console.error('[HiddenAgentWakeRecovery] Could not capture interrupted hidden tasks at suspend:', error);
      return [];
    });
    this.suspendedTasks = earlier
      ? Promise.all([earlier.catch((): InterruptedHiddenTask[] => []), capture]).then(([first, second]) => this.merge(first, second))
      : capture;
  }

  async resume(additionalTasks: RecoveryTask[] = [], beforeDispatch: Promise<void> = Promise.resolve()): Promise<void> {
    const suspended = this.suspendedTasks;
    this.suspendedTasks = undefined;
    this.awake = true;
    this.resumeBarrier = beforeDispatch;
    for (const wake of this.awakeWaiters) wake();
    this.awakeWaiters.clear();
    const interrupted = suspended
      ? await suspended.catch((error): InterruptedHiddenTask[] => {
        console.error('[HiddenAgentWakeRecovery] Interrupted hidden tasks unavailable at resume; scheduling chat continuations only:', error);
        return [];
      })
      : [];
    const tasks = [
      ...additionalTasks.map(task => this.withResumeBarrier(task)),
      ...interrupted.map(task => this.toRecoveryTask(task)),
    ];
    if (!tasks.length) return;
    // Readiness can wait through a user pause; do it before the scheduler admits
    // any task so paused workers do not consume one of the three resume slots.
    await this.resumeBarrier;
    await this.waitUntilReady?.();
    await this.scheduler.runStage({ name: 'resumes', tasks, concurrency: 3 });
  }

  private toRecoveryTask(task: InterruptedHiddenTask, retryRound = task.recoveryRound): RecoveryTask {
    return {
      id: `agent-job:${ task.job.jobId }:${ task.taskIndex }:g${ task.generation }${ retryRound ? `:r${ retryRound }` : '' }`,
      priority: task.job.createdAt ?? 0,
      run: () => this.resumeSerialized(task),
      onExhausted: () => this.scheduleLongTailRetry(task, retryRound + 1),
    };
  }

  private withResumeBarrier(task: RecoveryTask): RecoveryTask {
    return {
      ...task,
      run: async() => {
        await this.resumeBarrier;
        await task.run();
      },
    };
  }

  /** Cancels pending long-tail retries; later retries and resumes become no-ops. */
  dispose(): void {
    this.disposed = true;
    for (const timer of this.longTailTimers) clearTimeout(timer);
    this.longTailTimers.clear();
  }

  private scheduleLongTailRetry(task: InterruptedHiddenTask, retryRound: number): void {
    if (this.disposed) return;
    const longTailRound = (task.longTailRound ?? 0) + 1;
    if (longTailRound > this.backoff.maxLongTailRounds) {
      // Durable recovery paths (decision delivery, ownership change, next wake) take over from here.
      console.warn(`[HiddenAgentWakeRecovery] Giving up wake resume after ${ this.backoff.maxLongTailRounds } long-tail rounds for job=${ task.job.jobId } task=${ task.taskIndex }`);
      return;
    }
    this.suspendRound = Math.max(this.suspendRound, retryRound);
    const delayMs = this.backoff.delayFor(6);
    console.warn(`[HiddenAgentWakeRecovery] Resume deferred after bounded retries; scheduling round=${ retryRound } (long-tail ${ longTailRound }/${ this.backoff.maxLongTailRounds }) in ${ delayMs }ms for job=${ task.job.jobId } task=${ task.taskIndex }`);
    const next: InterruptedHiddenTask = { ...task, longTailRound };
    const timer = setTimeout(() => {
      this.longTailTimers.delete(timer);
      if (this.disposed) return;
      void Promise.resolve().then(() => this.waitUntilReady?.()).then(() => this.disposed ? undefined : this.scheduler.runStage({
        name: 'resumes',
        tasks: [this.toRecoveryTask(next, retryRound)],
        concurrency: 3,
      })).catch(error => console.error('[HiddenAgentWakeRecovery] Long-tail resume retry could not be scheduled:', error));
    }, delayMs);
    timer.unref?.();
    this.longTailTimers.add(timer);
  }

  private resumeSerialized(task: InterruptedHiddenTask): Promise<void> {
    const previous = this.resumesByThread.get(task.threadId);
    if (previous?.jobId === task.job.jobId && previous.taskIndex === task.taskIndex && previous.generation === task.generation) return previous.promise;
    const current = (previous?.promise ?? Promise.resolve()).catch(() => undefined).then(() => this.resumeUntilSettled(task));
    const settled = current.finally(() => {
      if (this.resumesByThread.get(task.threadId)?.promise === settled) this.resumesByThread.delete(task.threadId);
    });
    this.resumesByThread.set(task.threadId, { jobId: task.job.jobId, taskIndex: task.taskIndex, generation: task.generation, promise: settled });
    return settled;
  }

  private async resumeUntilSettled(task: InterruptedHiddenTask): Promise<void> {
    await this.waitUntilAwake();
    await this.resumeBarrier;
    const identity = `${ task.job.jobId }#${ task.taskIndex }#${ task.generation }#${ task.threadId }`;
    // Two wakes can capture the same interrupted run; once one replacement is accepted, a retry
    // queued by the other must not start a second graph on the same durable thread.
    if ((this.acceptedAtRound.get(identity) ?? 0) >= task.recoveryRound) return;
    if (!await this.isCurrentOwner(task)) return;
    const startedRound = this.suspendRound;
    const result = await this.resumeTask(task.job, task.taskIndex, task.generation, task.threadId);
    if (result === undefined || result === 'accepted') this.acceptedAtRound.set(identity, Math.max(startedRound, this.acceptedAtRound.get(identity) ?? 0));
    if (result !== 'deferred') return;
    // A pending decision has its own durable delivery path; retrying here would compete with it.
    if (await this.decisions.hasPendingDecision(task.threadId).catch(() => false)) return;
    throw new Error('Hidden worker recovery dispatch deferred');
  }

  private merge(first: InterruptedHiddenTask[], second: InterruptedHiddenTask[]): InterruptedHiddenTask[] {
    const byIdentity = new Map<string, InterruptedHiddenTask>();
    for (const task of [...first, ...second]) byIdentity.set(`${ task.job.jobId }#${ task.taskIndex }#${ task.generation }#${ task.threadId }`, task);
    return [...byIdentity.values()];
  }

  private async isCurrentOwner(task: InterruptedHiddenTask): Promise<boolean> {
    const current = await this.jobs.getJob(task.job.jobId);
    const row = current?.tasks[task.taskIndex];
    return current?.status === 'running' && current.visibility !== 'tab' && row?.status === 'running' && !row.returnedAt &&
      row.threadId === task.threadId && (row.generation ?? 1) === task.generation && (row.visibility ?? current.visibility) !== 'tab';
  }

  private async waitUntilAwake(): Promise<void> {
    if (this.awake) return;
    await new Promise<void>(resolve => this.awakeWaiters.add(resolve));
  }

  private async captureInterruptedTasks(recoveryRound: number): Promise<InterruptedHiddenTask[]> {
    const interrupted: InterruptedHiddenTask[] = [];
    for (const job of await this.jobs.list()) {
      if (job.status !== 'running' || job.visibility === 'tab') continue;
      job.tasks.forEach((task, taskIndex) => {
        const generation = task.generation ?? 1;
        if (task.status === 'running' && !task.returnedAt && task.threadId && (task.visibility ?? job.visibility) !== 'tab' &&
          this.runs.interrupt(job.jobId, taskIndex, task.threadId, generation)) {
        interrupted.push({ job, taskIndex, generation, threadId: task.threadId, recoveryRound });
        }
      });
    }
    return interrupted;
  }
}
