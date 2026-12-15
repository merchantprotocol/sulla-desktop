// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { QuotaWaitParkingPolicy } from './QuotaWaitParkingPolicy';

import type { QuotaWaitChatQueue, QuotaWaitChatTarget } from './QuotaWaitChatQueue';
import type { ProviderQuotaGate } from '../languagemodels/quota/ProviderQuotaGate';
import type { QuotaGateEvent } from '../languagemodels/quota/QuotaGateTypes';

interface ParkedTask {
  status?: string;
  threadId?: string;
  agentId?: string;
  waitReason?: string;
}

interface LiveJob {
  jobId: string;
  parentChannel?: string;
  tasks: ParkedTask[];
}

export interface QuotaWaitResumeTaskTarget {
  jobId: string;
  taskIndex: number;
  channel: string;
  threadId: string;
  agentId?: string;
  providerId: string;
  accountRef?: string;
  waitReason?: string;
}

export interface QuotaWaitResumePorts {
  liveJobs(): Promise<LiveJob[]>;
  cancelWait(jobId: string, taskIndex: number): Promise<unknown>;
  wakeTask(target: QuotaWaitResumeTaskTarget): Promise<boolean>;
  retryTask?(target: QuotaWaitResumeTaskTarget): Promise<void>;
  wakeChat(target: QuotaWaitChatTarget): Promise<boolean>;
  ready(): Promise<void>;
  pause?(ms: number): Promise<void>;
}

/** Resumes quota-parked tasks and queued chat turns in a bounded staggered stream. */
export class QuotaWaitResumeCoordinator {
  private static readonly STAGGER_MS = 2_000;
  private static readonly DUPLICATE_WAKE_WINDOW_MS = 60_000;
  private readonly providerQueues = new Map<string, Promise<void>>();
  private readonly duplicateWakeUntil = new Map<string, number>();
  private unsubscribe?: () => void;

  constructor(
    private readonly gate: ProviderQuotaGate,
    private readonly chats: QuotaWaitChatQueue,
    private readonly ports: QuotaWaitResumePorts,
  ) {}

  async start(): Promise<void> {
    this.unsubscribe ??= this.gate.onChange(event => {
      if (event.type === 'cleared') void this.resume(event).catch(error => console.warn('[QuotaWaitResume] Could not resume quota wait.', error));
    });
    await this.gate.init();
    this.gate.sweep();
  }

  /** Reconcile persisted parked work after startup without blocking service initialization. */
  async reconcilePendingWaits(): Promise<void> { await this.resumeExpiredAtBoot() }

  /** Catch a gate that cleared between a failed turn and enqueueing its input. */
  async resumeIfClear(providerId: string, accountRef?: string): Promise<void> {
    if (this.gateStillBlocks(providerId, accountRef)) return;
    await this.resume({ type: 'cleared', providerId, accountRef, cause: 'expired' });
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Used after an explicit route switch when the old account key is no longer available to clear. */
  async resumeSwitched(providerId: string, accountRef?: string): Promise<void> {
    await this.resume({ type: 'cleared', providerId, accountRef, cause: 'human' }, true);
  }

  private async resumeExpiredAtBoot(): Promise<void> {
    const jobs = await this.ports.liveJobs();
    const pendingChats = await this.chats.pending();
    const identities = new Map<string, { providerId: string; accountRef?: string }>();
    for (const job of jobs) for (const task of job.tasks) {
      const identity = QuotaWaitParkingPolicy.waitIdentity(task.waitReason);
      if (task.status === 'parked' && identity) identities.set(this.key(identity.providerId, identity.accountRef), identity);
    }
    for (const chat of pendingChats) identities.set(this.key(chat.providerId, chat.accountRef), { providerId: chat.providerId, accountRef: chat.accountRef });
    for (const identity of identities.values()) {
      if (!this.gateStillBlocks(identity.providerId, identity.accountRef)) {
        await this.resume({ type: 'cleared', ...identity, cause: 'expired' });
      }
    }
  }

  private resume(event: Extract<QuotaGateEvent, { type: 'cleared' }>, force = false): Promise<void> {
    const provider = event.providerId.toLowerCase();
    const prior = this.providerQueues.get(provider) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(() => this.resumeOne(event, force));
    this.providerQueues.set(provider, next);
    return next.finally(() => {
      if (this.providerQueues.get(provider) === next) this.providerQueues.delete(provider);
    });
  }

  private async resumeOne(event: Extract<QuotaGateEvent, { type: 'cleared' }>, force = false): Promise<void> {
    this.pruneExpiredCooldowns();
    await this.ports.ready();
    const jobs = await this.ports.liveJobs();
    const pendingChats = await this.chats.pending();
    const taskWork: Array<{ jobId: string; taskIndex: number; run(): Promise<boolean> }> = [];
    const chatWork: Array<{ run(): Promise<boolean> }> = [];
    for (const job of jobs) for (let taskIndex = 0; taskIndex < job.tasks.length; taskIndex++) {
        const task = job.tasks[taskIndex];
        const identity = QuotaWaitParkingPolicy.waitIdentity(task.waitReason);
        const targetKey = this.taskTargetKey(job.jobId, taskIndex, task.waitReason);
        if (task.status !== 'parked') { this.duplicateWakeUntil.delete(targetKey); continue }
        if (!identity || !this.matches(event, identity) || this.isCoolingDown(targetKey)) continue;
        if (!force && this.gateStillBlocks(identity.providerId, identity.accountRef)) continue;
        const threadId = task.threadId;
        if (!threadId) continue;
        taskWork.push({ jobId: job.jobId, taskIndex, run: async() => {
          if (this.isCoolingDown(targetKey)) return false;
          this.cooldown(targetKey);
          let accepted = false;
          const target = {
            jobId: job.jobId, taskIndex, channel: job.parentChannel || 'sulla-desktop',
            threadId, agentId: task.agentId,
            providerId: identity.providerId, accountRef: identity.accountRef, waitReason: task.waitReason,
          };
          try {
            accepted = await this.ports.wakeTask(target);
            if (!accepted) await this.ports.retryTask?.(target);
            return accepted;
          } finally {
            if (!accepted) this.duplicateWakeUntil.delete(targetKey);
          }
        } });
    }
    for (const chat of pendingChats) {
        const targetKey = this.chatTargetKey(chat);
        if (!this.matches(event, chat) || this.isCoolingDown(targetKey) || (!force && this.gateStillBlocks(chat.providerId, chat.accountRef))) continue;
        chatWork.push({ run: async() => {
          if (this.isCoolingDown(targetKey)) return false;
          this.cooldown(targetKey);
          let accepted = false;
          try {
            accepted = await this.ports.wakeChat(chat);
            if (accepted) await this.chats.remove(chat);
            return accepted;
          } finally {
            if (!accepted) this.duplicateWakeUntil.delete(targetKey);
          }
        } });
    }
    // Remove every matching scheduler timer before the first staggered wake.
    // Otherwise a timer at the original deadline can bypass this coordinator.
    const cancelled = await Promise.all(taskWork.map(async target => {
      try {
        await this.ports.cancelWait(target.jobId, target.taskIndex);
        return true;
      } catch (error) {
        console.warn('[QuotaWaitResume] Could not cancel a parked task timer before resume.', error);
        return false;
      }
    }));
    const work: Array<{ run(): Promise<boolean> }> = [
      ...taskWork.flatMap((target, index) => cancelled[index] ? [{ run: target.run }] : []),
      ...chatWork,
    ];
    for (let index = 0; index < work.length; index++) {
      if (index > 0) await (this.ports.pause?.(QuotaWaitResumeCoordinator.STAGGER_MS) ?? this.delay(QuotaWaitResumeCoordinator.STAGGER_MS));
      await work[index].run().catch(error => console.warn('[QuotaWaitResume] One parked agent could not be woken.', error));
    }
  }

  private gateStillBlocks(providerId: string, accountRef?: string): boolean {
    return this.gate.activeEntries().some(entry => entry.providerId.toLowerCase() === providerId.toLowerCase()
      && (!entry.accountRef || (accountRef && entry.accountRef === accountRef)));
  }

  private matches(event: { providerId: string; accountRef?: string }, target: { providerId: string; accountRef?: string }): boolean {
    if (event.providerId.toLowerCase() !== target.providerId.toLowerCase()) return false;
    return event.accountRef === undefined || target.accountRef === event.accountRef;
  }

  private taskTargetKey(jobId: string, taskIndex: number, waitReason?: string): string {
    return `task:${jobId}:${taskIndex}:${waitReason ?? ''}`;
  }

  private chatTargetKey(chat: QuotaWaitChatTarget): string {
    return `chat:${chat.providerId.toLowerCase()}:${chat.accountRef ?? 'provider'}:${chat.channel}:${chat.threadId}`;
  }

  private isCoolingDown(targetKey: string): boolean {
    const until = this.duplicateWakeUntil.get(targetKey);
    if (until === undefined) return false;
    if (until > Date.now()) return true;
    this.duplicateWakeUntil.delete(targetKey);
    return false;
  }

  private cooldown(targetKey: string): void {
    this.duplicateWakeUntil.set(targetKey, Date.now() + QuotaWaitResumeCoordinator.DUPLICATE_WAKE_WINDOW_MS);
  }

  private pruneExpiredCooldowns(): void {
    const now = Date.now();
    for (const [targetKey, until] of this.duplicateWakeUntil) if (until <= now) this.duplicateWakeUntil.delete(targetKey);
  }

  private key(providerId: string, accountRef?: string): string { return `${providerId.toLowerCase()}:${accountRef ?? 'provider'}` }

  private delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)) }
}
