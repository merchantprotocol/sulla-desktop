// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';

export interface HiddenWorkerGraphStore { get(threadId: string): { metadata: any } | undefined }
export interface ActiveAgentJobs { list(): Promise<AgentJob[]>; getJob(jobId: string): Promise<AgentJob | undefined> }
export type HiddenWorkerResumeResult = 'accepted' | 'deferred' | 'stale';
export type HiddenWorkerResume = (job: AgentJob, taskIndex: number, generation: number, threadId: string) => void | HiddenWorkerResumeResult | Promise<void | HiddenWorkerResumeResult>;

export interface PendingDecisionReader {
  hasPendingDecision(threadId: string, custody: import('../database/models/AgentJobMessagingModel').DelegatedDecisionCustody): Promise<boolean>;
}

interface InterruptedHiddenTask { job: AgentJob; taskIndex: number; generation: number; threadId: string }

/** Exponential retry delays with a ceiling, so a long-deferred wake does not poll every second for hours. */
export class WakeRetryBackoff {
  constructor(private readonly initialMs = 1_000, private readonly maxMs = 60_000, private readonly factor = 2) {}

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
    metadata.options?.abort?.abort();
    return true;
  }
}

/** Snapshots running hidden tasks at suspend, interrupts their dead streams, then re-dispatches on wake. */
export class HiddenAgentWakeRecovery {
  private suspendedTasks?: Promise<InterruptedHiddenTask[]>;
  private readonly resumesByThread = new Map<string, { jobId: string; taskIndex: number; generation: number; promise: Promise<void> }>();
  private readonly awakeWaiters = new Set<() => void>();
  private awake = true;

  constructor(
    private readonly jobs: ActiveAgentJobs,
    private readonly runs: HiddenAgentRunInterrupter,
    private readonly resumeTask: HiddenWorkerResume,
    private readonly decisions: PendingDecisionReader = { hasPendingDecision: async() => false },
    private readonly backoff: WakeRetryBackoff = new WakeRetryBackoff(),
  ) {}

  /** A repeated suspend before resume keeps every task interrupted so far, not just the latest capture. */
  suspend(): void {
    this.awake = false;
    const earlier = this.suspendedTasks;
    const capture = this.captureInterruptedTasks();
    this.suspendedTasks = earlier
      ? Promise.all([earlier.catch((): InterruptedHiddenTask[] => []), capture]).then(([first, second]) => this.merge(first, second))
      : capture;
  }

  async resume(): Promise<void> {
    const suspended = this.suspendedTasks;
    this.suspendedTasks = undefined;
    this.awake = true;
    for (const wake of this.awakeWaiters) wake();
    this.awakeWaiters.clear();
    if (!suspended) return;
    await Promise.all((await suspended).map(task => this.resumeSerialized(task)));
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
    for (let attempt = 0; ; attempt++) {
      await this.waitUntilAwake();
      if (!await this.isCurrentOwner(task)) return;
      if (await this.resumeTask(task.job, task.taskIndex, task.generation, task.threadId) !== 'deferred') return;
      // Decision delivery wakes a worker waiting on a decision; polling here would spin for as long as the human takes.
      if (await this.decisions.hasPendingDecision(task.threadId, {
        jobId: task.job.jobId, taskIndex: task.taskIndex, generation: task.generation, threadId: task.threadId,
      }).catch(() => false)) return;
      await this.waitBeforeRetry(this.backoff.delayFor(attempt));
    }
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

  private waitBeforeRetry(delayMs: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
  }

  private async captureInterruptedTasks(): Promise<InterruptedHiddenTask[]> {
    const interrupted: InterruptedHiddenTask[] = [];
    for (const job of await this.jobs.list()) {
      if (job.status !== 'running' || job.visibility === 'tab') continue;
      job.tasks.forEach((task, taskIndex) => {
        const generation = task.generation ?? 1;
        if (task.status === 'running' && !task.returnedAt && task.threadId && (task.visibility ?? job.visibility) !== 'tab' &&
          this.runs.interrupt(job.jobId, taskIndex, task.threadId, generation)) {
          interrupted.push({ job, taskIndex, generation, threadId: task.threadId });
        }
      });
    }
    return interrupted;
  }
}
