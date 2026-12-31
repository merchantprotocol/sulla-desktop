// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { AgentJob, AgentJobResult, AgentJobTask } from '../../tools/agents/jobRegistry';
import { AgentCompletionInboxService, type CompletionRecoveryOwnershipGuard, type PendingCompletion } from './AgentCompletionInboxService';
import { CompletionKey } from './CompletionKey';

export interface PendingCompletionSource {
  getPendingCompletions?(): Promise<AgentJob[]>;
  pendingCompletions?(): Promise<AgentJob[]>;
  /** Builds a parent-facing result for older accepted returns without a stored formatted snapshot. */
  acceptedResult?(job: AgentJob, taskIndex: number): Promise<AgentJobResult | undefined>;
}

/** Optional durable route for completions whose parent is not a local graph. */
export interface PendingCompletionSink {
  deliverPending(job: AgentJob, taskIndex: number, result: AgentJobResult): Promise<boolean | undefined>;
}

export interface CompletionRecoveryTimer {
  every(callback: () => void, intervalMs: number): ReturnType<typeof setInterval>;
  clear(timer: ReturnType<typeof setInterval>): void;
}

export class SystemCompletionRecoveryTimer implements CompletionRecoveryTimer {
  every(callback: () => void, intervalMs: number): ReturnType<typeof setInterval> { return setInterval(callback, intervalMs); }
  clear(timer: ReturnType<typeof setInterval>): void { clearInterval(timer); }
}

/** Decides whether a task result has already entered a parent turn. */
export class CompletionDeliveryPolicy {
  isDelivered(job: AgentJob, task: AgentJobTask): boolean {
    return Boolean(task.completionDeliveredAt || job.completionDeliveredAt);
  }
}

/** Owns restart recovery state and re-enqueues each undelivered task independently. */
export class AgentCompletionRecoveryService extends Service {
  private recoveryPromise: Promise<void> | null = null;
  private readonly inFlight = new Set<string>();
  private recoveryOwnershipGuard?: CompletionRecoveryOwnershipGuard;
  private pendingCompletionSink?: PendingCompletionSink;

  constructor(
    private readonly source: PendingCompletionSource,
    private readonly inbox: AgentCompletionInboxService,
    private readonly deliveryPolicy = new CompletionDeliveryPolicy(),
    private readonly clock: () => number = Date.now,
    private readonly timer: CompletionRecoveryTimer = new SystemCompletionRecoveryTimer(),
  ) {
    super();
  }

  /**
   * Registers the authoritative synchronous owner check used only by recovery
   * when ordinary replay is blocked by a stale in-memory claim. It must include
   * live executions, handoffs, queued admission and runner-owned threads
   * (running, parking, parked or resuming); absent evidence fails closed.
   */
  registerRecoveryOwnershipGuard(guard: CompletionRecoveryOwnershipGuard): void {
    this.recoveryOwnershipGuard = guard;
  }

  registerPendingCompletionSink(sink: PendingCompletionSink): void {
    this.pendingCompletionSink = sink;
  }

  start(intervalMs = 120_000, minimumAgeMs = 120_000): void {
    if (this.sweepTimer) return;
    this.sweepAgeMs = minimumAgeMs;
    this.sweepTimer = this.timer.every(() => { void this.recover(this.sweepAgeMs).catch(error => console.warn('[AgentCompletionRecovery] sweep failed:', error)); }, intervalMs);
    (this.sweepTimer as any).unref?.();
  }

  isRunning(): boolean {
    return this.sweepTimer !== undefined;
  }

  private sweepTimer?: ReturnType<typeof setInterval>;
  private sweepAgeMs = 0;

  /** Startup/explicit recovery is immediate; the background sweep supplies its age threshold. */
  recover(minimumAgeMs = 0): Promise<void> {
    if (!this.recoveryPromise) {
      this.recoveryPromise = this.recoverPending(minimumAgeMs).finally(() => {
        this.recoveryPromise = null;
      });
    }
    return this.recoveryPromise;
  }

  dispose(): void {
    if (this.sweepTimer) this.timer.clear(this.sweepTimer);
    this.sweepTimer = undefined;
    this.inFlight.clear();
    this.recoveryPromise = null;
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }

  private async recoverPending(minimumAgeMs: number): Promise<void> {
    const jobs = this.source.getPendingCompletions
      ? await this.source.getPendingCompletions()
      : await this.source.pendingCompletions?.() ?? [];
    const pending: Array<{ job: AgentJob; task: AgentJobTask & { completionFirstDeliveredAt?: number }; taskIndex: number; result: AgentJobResult; queuedAtMs: number }> = [];
    for (const job of jobs) {
      const hasPendingAcceptedReturn = job.tasks.some(task => task.returnedAt !== undefined && !this.deliveryPolicy.isDelivered(job, task));
      if ((job.status === 'stopped' && !hasPendingAcceptedReturn) || this.inFlight.has(job.jobId) || !job.parentChannel || !job.parentThreadId) continue;
      this.inFlight.add(job.jobId);
      try {
        for (let taskIndex = 0; taskIndex < job.tasks.length; taskIndex++) {
          const task = job.tasks[taskIndex] as AgentJobTask & { completionFirstDeliveredAt?: number };
          // An explicit stop still suppresses ordinary stopped-task notices,
          // but it cannot erase a contract that was durably accepted first.
          if (job.status === 'stopped' && task.returnedAt === undefined) continue;
          if (this.deliveryPolicy.isDelivered(job, task)) continue;
          const result = task.returnedAt !== undefined
            ? task.acceptedResult ?? await this.source.acceptedResult?.(job, taskIndex) ?? task.completion ?? job.results[taskIndex]
            : task.completion ?? job.results[taskIndex];
          // Older persisted jobs may not have timestamps; treat them as long-pending
          // so an immediate startup recovery still delivers their saved completion.
          const queuedAtMs = task.returnedAt ?? task.finishedAt ?? job.finishedAt ?? job.createdAt ?? 0;
          // Immediate (startup/explicit) recovery has no age gate: a durable
          // timestamp slightly ahead of this process clock must not strand it.
          if (result && (minimumAgeMs <= 0 || this.clock() - queuedAtMs >= minimumAgeMs)) pending.push({ job, task, taskIndex, result, queuedAtMs });
        }
      } catch (error) {
        console.warn(`[AgentCompletionRecovery] delivery preparation failed for ${ job.jobId }; will retry:`, error);
      } finally {
        this.inFlight.delete(job.jobId);
      }
    }

    // After a restart, replay accepted children in the order they won durable
    // acceptance, not task-index or aggregate-job settlement order.
    pending.sort((left, right) => left.queuedAtMs - right.queuedAtMs || left.job.createdAt - right.job.createdAt || left.taskIndex - right.taskIndex);
    const recipients = new Map<string, { channel: string; threadId: string }>();
    for (const { job, task, taskIndex, result, queuedAtMs } of pending) {
      const channel = job.parentChannel!;
      const threadId = job.parentThreadId!;
      const completion: PendingCompletion = {
        jobId: job.jobId,
        taskIndex,
        inputProducerId: CompletionKey.inputProducerId({ jobId: job.jobId, taskIndex }),
        results: [result],
        acceptedResult: task.returnedAt !== undefined,
        ...(job.parentJobDetached ? { detachedFromParentJob: true } : {}),
        queuedAtMs,
        notice: task.completionFirstDeliveredAt
          ? `[re-delivery: first delivered at ${new Date(task.completionFirstDeliveredAt).toISOString()}] [job state: ${job.status}]\n\n${result.output}`
          : undefined,
      };
      const routed = await this.pendingCompletionSink?.deliverPending(job, taskIndex, result);
      if (routed !== undefined) continue;
      // One identity everywhere: a result already consumed, backing off, or
      // rerouted into another thread's inbox (orphaned from a failed manager)
      // is never replayed again from the durable record.
      if (this.inbox.isSettledOrQueuedElsewhere(completion, channel, threadId)) continue;
      const inserted = this.inbox.replay(channel, threadId, completion, false);
      if (!inserted && this.recoveryOwnershipGuard) {
        this.inbox.replayExpiredClaim(
          channel,
          threadId,
          completion,
          this.recoveryOwnershipGuard,
          AgentCompletionInboxService.CLAIM_RECOVERY_MINIMUM_AGE_MS,
          false,
        );
      }
      recipients.set(`${ channel }|${ threadId }`, { channel, threadId });
    }
    for (const recipient of recipients.values()) this.inbox.notifyReady(recipient.channel, recipient.threadId);
  }
}
