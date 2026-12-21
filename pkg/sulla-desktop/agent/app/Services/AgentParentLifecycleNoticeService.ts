// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob, AgentParentLifecycleNotice } from '../../tools/agents/jobRegistry';
import type { AgentInbox, AgentInboxEntry, AgentInboxTarget } from '../../services/AgentInbox';
import { AgentParentLifecycleStalenessPolicy } from './AgentParentLifecycleStalenessPolicy';
import type { AgentStateService } from './AgentStateService';

type Inbox = Pick<AgentInbox, 'queue' | 'wakePending'> & Partial<Pick<AgentInbox, 'replayLifecyclePending'>>;

/** Drains task-JSON outbox notices into the durable, deduplicated parent inbox. */
export class AgentParentLifecycleNoticeService {
  private unsubscribe?: () => void;
  private readonly drains = new Map<string, Promise<void>>();
  private readonly requested = new Set<string>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly deliveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryCounts = new Map<string, number>();
  private stopped = true;

  constructor(
    private readonly states: AgentStateService,
    private readonly inbox: Inbox,
    private readonly now: () => number = Date.now,
    private readonly staleness: AgentParentLifecycleStalenessPolicy = new AgentParentLifecycleStalenessPolicy(),
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.unsubscribe = this.states.onJobChange((previous, next) => {
      if (next.tasks.some(task => (task.parentLifecycleNotices?.length ?? 0) > 0)) void this.requestDrain(next.jobId);
      this.wakeResumedParents(previous, next);
    });
  }

  async recover(): Promise<void> {
    await Promise.all((await this.states.pendingParentLifecycleNoticeJobIds()).map(jobId => this.requestDrain(jobId)));
    await this.recoverLifecycleInbox();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    for (const timer of this.deliveryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.deliveryTimers.clear();
    this.retryCounts.clear();
    this.requested.clear();
  }

  private requestDrain(jobId: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.requested.add(jobId);
    const existing = this.drains.get(jobId);
    if (existing) return existing;
    const run = async() => {
      while (this.requested.delete(jobId) && !this.stopped) {
        try {
          await this.drain(jobId);
          this.retryCounts.delete(jobId);
          const retry = this.retryTimers.get(jobId);
          if (retry) clearTimeout(retry);
          this.retryTimers.delete(jobId);
        } catch {
          this.scheduleRetry(jobId);
          return;
        }
      }
    };
    const pending = run().finally(() => {
      if (this.drains.get(jobId) === pending) this.drains.delete(jobId);
      if (this.requested.has(jobId) && !this.stopped) void this.requestDrain(jobId);
    });
    this.drains.set(jobId, pending);
    return pending;
  }

  private async drain(jobId: string): Promise<void> {
    if (this.stopped) return;
    const job = await this.states.job(jobId);
    if (!job) return;
    const grouped = new Map<string, AgentInboxTarget>();
    let earliestFutureNotice: number | undefined;

    for (const [taskIndex, task] of job.tasks.entries()) {
      for (const notice of task.parentLifecycleNotices ?? []) {
        if (this.stopped) return;
        if (notice.deliverAfter && notice.deliverAfter > this.now()) {
          earliestFutureNotice = Math.min(earliestFutureNotice ?? notice.deliverAfter, notice.deliverAfter);
          continue;
        }
        if (this.completionOwnsTerminalNotice(job, taskIndex, notice)
          || this.staleness.isNoticeObsolete(job, taskIndex, notice.state, notice.generation)) {
          await this.acknowledge(jobId, taskIndex, notice.id);
          continue;
        }

        const entry = this.toInboxEntry(job, taskIndex, notice);
        // The parent mailbox insert is idempotent by messageId. Only after it
        // is durable may the atomic task outbox record be cleared.
        await this.inbox.queue(entry);
        await this.acknowledge(jobId, taskIndex, notice.id);
        const key = this.targetKey(entry.target);
        grouped.set(key, entry.target);
      }
    }

    for (const target of grouped.values()) {
      if (this.stopped) return;
      // A failed wake leaves the durable parent inbox row unread; retry,
      // startup replay, and subsequent parent-resume events can deliver it.
      try {
        const delivered = await this.inbox.wakePending(target, { lifecycleOnly: true });
        if (delivered > 0) this.clearTargetRetry(target);
      } catch (error) {
        this.scheduleTargetRetry(target);
        throw error;
      }
    }
    if (earliestFutureNotice === undefined) this.clearDeliveryTimer(jobId);
    else this.scheduleDelivery(jobId, earliestFutureNotice);
  }

  private async recoverLifecycleInbox(): Promise<void> {
    try {
      await this.inbox.replayLifecyclePending?.();
      const timer = this.retryTimers.get('@lifecycle-inbox');
      if (timer) clearTimeout(timer);
      this.retryTimers.delete('@lifecycle-inbox');
      this.retryCounts.delete('@lifecycle-inbox');
    } catch {
      this.scheduleLifecycleInboxRetry();
    }
  }

  private scheduleLifecycleInboxRetry(): void {
    const key = '@lifecycle-inbox';
    if (this.stopped || this.retryTimers.has(key)) return;
    const attempt = (this.retryCounts.get(key) ?? 0) + 1;
    this.retryCounts.set(key, attempt);
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      void this.recoverLifecycleInbox();
    }, delay);
    timer.unref?.();
    this.retryTimers.set(key, timer);
  }

  private completionOwnsTerminalNotice(job: AgentJob, taskIndex: number, notice: AgentParentLifecycleNotice): boolean {
    if (!['failed', 'stopped', 'blocked'].includes(notice.state)) return false;
    const task = job.tasks[taskIndex];
    if ((task.generation ?? 1) !== notice.generation) return false;
    if (notice.state === 'stopped' && task.parentLifecycleWakeOwner === 'lifecycle') return false;
    // A completion of any result kind owns its own parent handoff. The
    // job-level marker is not task-specific (and stopCascade also sets it), so
    // it must never suppress a sibling's lifecycle notice.
    return Boolean(task.completion || task.completionDeliveredAt);
  }

  private async acknowledge(jobId: string, taskIndex: number, noticeId: string): Promise<void> {
    await this.states.mutateJob(jobId, current => {
      const task = current.tasks[taskIndex];
      if (!task?.parentLifecycleNotices?.some(notice => notice.id === noticeId)) return undefined;
      const remaining = task.parentLifecycleNotices.filter(notice => notice.id !== noticeId);
      const replacement = { ...task };
      if (remaining.length) replacement.parentLifecycleNotices = remaining;
      else delete replacement.parentLifecycleNotices;
      return { ...current, tasks: current.tasks.map((item, index) => index === taskIndex ? replacement : item) };
    }, undefined, false);
  }

  private toInboxEntry(job: AgentJob, taskIndex: number, notice: AgentParentLifecycleNotice): AgentInboxEntry {
    const dependency = notice.dependency?.kind === 'live-children'
      ? `Dependency: waiting on ${ notice.dependency.count } live child task(s).`
      : undefined;
    const body = [
      '[Direct child lifecycle notice]',
      `A child agent entered the ${ notice.state } state.`,
      `Reason: ${ notice.reason }.`,
      ...(dependency ? [dependency] : []),
      `Child job: ${ job.jobId }; task: ${ taskIndex }; generation: ${ notice.generation }.`,
      'This is a state notice, not a completed result. Check the child before deciding what to do.',
    ].join('\n');
    const childThread = job.tasks[taskIndex]?.threadId;
    return {
      target: { channel: notice.channel, threadId: notice.threadId },
      envelope: {
        from: 'sulla-desktop', kind: 'parent', body,
        senderChannel: job.parentChannel,
        ...(childThread ? { senderThreadId: childThread } : {}),
        senderJobId: job.jobId,
        senderLabel: 'child agent',
        ids: {
          messageId: `parent-lifecycle:${ notice.id }`, jobId: job.jobId, taskIndex,
          ...(childThread ? { threadId: childThread } : {}), parentLifecycleNotice: true,
        },
      },
    };
  }

  private wakeResumedParents(previous: AgentJob, next: AgentJob): void {
    for (const [taskIndex, task] of next.tasks.entries()) {
      const before = previous.tasks[taskIndex];
      if (task.status !== 'running' || before?.status === 'running' || !task.threadId) continue;
      const target = { channel: next.parentChannel ?? 'sulla-desktop', threadId: task.threadId, agentId: task.agentId };
      void this.inbox.wakePending(target).then(delivered => {
        if (delivered > 0) this.clearTargetRetry(target);
      }).catch(() => this.scheduleTargetRetry(target));
    }
  }

  private scheduleRetry(jobId: string): void {
    if (this.stopped || this.retryTimers.has(jobId)) return;
    const attempt = (this.retryCounts.get(jobId) ?? 0) + 1;
    this.retryCounts.set(jobId, attempt);
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      this.retryTimers.delete(jobId);
      void this.requestDrain(jobId);
    }, delay);
    timer.unref?.();
    this.retryTimers.set(jobId, timer);
  }

  private scheduleDelivery(jobId: string, at: number): void {
    this.clearDeliveryTimer(jobId);
    const timer = setTimeout(() => {
      this.deliveryTimers.delete(jobId);
      void this.requestDrain(jobId);
    }, Math.max(0, at - this.now()));
    timer.unref?.();
    this.deliveryTimers.set(jobId, timer);
  }

  private clearDeliveryTimer(jobId: string): void {
    const timer = this.deliveryTimers.get(jobId);
    if (timer) clearTimeout(timer);
    this.deliveryTimers.delete(jobId);
  }

  private scheduleTargetRetry(target: AgentInboxTarget): void {
    const key = `target:${ this.targetKey(target) }`;
    if (this.stopped || this.retryTimers.has(key)) return;
    const attempt = (this.retryCounts.get(key) ?? 0) + 1;
    this.retryCounts.set(key, attempt);
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempt - 1, 6));
    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      void this.inbox.wakePending(target).then(delivered => {
        if (delivered > 0) this.retryCounts.delete(key);
      }).catch(() => this.scheduleTargetRetry(target));
    }, delay);
    timer.unref?.();
    this.retryTimers.set(key, timer);
  }

  private clearTargetRetry(target: AgentInboxTarget): void {
    const key = `target:${ this.targetKey(target) }`;
    const timer = this.retryTimers.get(key);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(key);
    this.retryCounts.delete(key);
  }

  private targetKey(target: AgentInboxTarget): string { return JSON.stringify([target.channel, target.threadId]); }
}
