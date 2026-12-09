// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { StopPrincipalValue } from '../ValueObjects/StopPrincipal';
import type { JobStopService } from './JobStopService';

type TimerHandle = ReturnType<typeof setTimeout>;
export interface JobWrapUpTimer {
  schedule(delayMs: number, callback: () => void): TimerHandle;
  cancel(handle: TimerHandle): void;
}

export class SystemJobWrapUpTimer implements JobWrapUpTimer {
  schedule(delayMs: number, callback: () => void): TimerHandle {
    const handle = setTimeout(callback, delayMs);
    (handle as TimerHandle & { unref?: () => void }).unref?.();
    return handle;
  }
  cancel(handle: TimerHandle): void { clearTimeout(handle); }
}

export interface JobWrapUpMessageSender {
  send(input: {
    jobId: string;
    taskIndex?: number;
    message: string;
    onQueued?: (message: { id: string; taskIndex: number; threadId: string }) => void | Promise<void>;
  }): Promise<unknown>;
}

export interface JobWrapUpTaskReceipt {
  taskIndex: number;
  delivery: 'delivered' | 'queued' | 'not-queued' | 'already-requested';
}

interface PendingWrapUp {
  jobId: string;
  taskIndex: number;
  threadId: string;
  principal: StopPrincipalValue;
  reason: string;
  delayMs: number;
}

export class JobWrapUpService extends Service {
  private readonly timers = new Map<string, TimerHandle>();
  private readonly pendingMessages = new Map<string, PendingWrapUp>();
  private readonly pendingTasks = new Map<string, string>();

  constructor(
    private readonly stops: JobStopService,
    private readonly messages: JobWrapUpMessageSender,
    private readonly timer: JobWrapUpTimer = new SystemJobWrapUpTimer(),
  ) { super(); }

  private key(jobId: string, taskIndex: number): string { return `${ jobId }:${ taskIndex }`; }

  async request(
    jobId: string,
    taskIndexes: number[],
    principal: StopPrincipalValue,
    reason: string,
    gracePeriodSeconds: number,
    message: string,
  ): Promise<JobWrapUpTaskReceipt[]> {
    const receipts: JobWrapUpTaskReceipt[] = [];
    for (const taskIndex of taskIndexes) {
      const key = this.key(jobId, taskIndex);
      if (this.timers.has(key) || this.pendingTasks.has(key)) {
        receipts.push({ taskIndex, delivery: 'already-requested' });
        continue;
      }
      const pending: PendingWrapUp = {
        jobId, taskIndex, threadId: '', principal, reason,
        delayMs: Math.max(1, gracePeriodSeconds || 120) * 1_000,
      };
      let messageId: string | undefined;
      await this.messages.send({ jobId, taskIndex, message, onQueued: queued => {
        if (queued.taskIndex !== taskIndex || !queued.id) return;
        messageId = queued.id;
        pending.threadId = queued.threadId;
        this.pendingMessages.set(queued.id, pending);
        this.pendingTasks.set(key, queued.id);
      } });
      receipts.push({ taskIndex, delivery: messageId ? this.timers.has(key) ? 'delivered' : 'queued' : 'not-queued' });
    }
    return receipts;
  }

  /** Grace begins only when a provider boundary acknowledges this exact message. */
  messagesConsumed(ids: string[], threadId: string): void {
    for (const id of ids) {
      const pending = this.pendingMessages.get(id);
      if (!pending || (pending.threadId && pending.threadId !== threadId)) continue;
      this.pendingMessages.delete(id);
      this.pendingTasks.delete(this.key(pending.jobId, pending.taskIndex));
      this.scheduleStop(pending);
    }
  }

  private scheduleStop(pending: PendingWrapUp): void {
    const key = this.key(pending.jobId, pending.taskIndex);
    if (this.timers.has(key)) return;
    const handle = this.timer.schedule(pending.delayMs, () => {
      this.timers.delete(key);
      void this.stops.stopTask(pending.jobId, pending.taskIndex, pending.principal, pending.reason);
    });
    this.timers.set(key, handle);
  }

  /** Called by job lifecycle settlement paths; a returned/settled task wins the grace race. */
  taskSettled(jobId: string, taskIndex: number): void {
    const key = this.key(jobId, taskIndex);
    const pendingId = this.pendingTasks.get(key);
    if (pendingId) {
      this.pendingTasks.delete(key);
      this.pendingMessages.delete(pendingId);
    }
    const handle = this.timers.get(key);
    if (!handle) return;
    this.timer.cancel(handle);
    this.timers.delete(key);
  }

  /** A whole job settlement invalidates every outstanding grace timer. */
  jobSettled(jobId: string): void {
    for (const [key, messageId] of this.pendingTasks) {
      if (key.startsWith(`${ jobId }:`)) {
        this.pendingTasks.delete(key);
        this.pendingMessages.delete(messageId);
      }
    }
    for (const [key, handle] of this.timers) {
      if (key.startsWith(`${ jobId }:`)) {
        this.timer.cancel(handle);
        this.timers.delete(key);
      }
    }
  }
}
