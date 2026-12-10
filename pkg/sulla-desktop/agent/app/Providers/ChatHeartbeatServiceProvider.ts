// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { ChatHeartbeatAuthority, type ChatHeartbeatRoute } from '../../services/ChatHeartbeatAuthority';
import { ChatHeartbeatDeliveryService } from '../../services/ChatHeartbeatDeliveryService';
import { HeartbeatNoticeBuilder } from '../../services/HeartbeatNoticeBuilder';
import type { ChatHeartbeatThreadTask } from '../../services/ChatHeartbeatRegistrationService';
import { ChatHeartbeatJobRepository, type ChatHeartbeatJobRecordStore } from '../Repositories/ChatHeartbeatJobRepository';
import { ChatHeartbeatRepository, type ChatHeartbeatRecord, type ChatHeartbeatRecordStore } from '../Repositories/ChatHeartbeatRepository';
import { BackendGraphWebSocketService } from '../../services/BackendGraphWebSocketService';
import { getWebSocketClientService } from '../../services/WebSocketClientService';
import { acquireChatActivity, releaseChatActivity } from '@pkg/main/SleepPreventionService';
import { postgresClient } from '../../database/PostgresClient';
import {
  normalizeChatHeartbeatConfig,
} from '@pkg/shared/chatHeartbeat';
import type { AgentJob } from '../../tools/agents/jobRegistry';

interface AgentJobChangeSource {
  onJobChange(listener: (previous: AgentJob, next: AgentJob) => void | Promise<void>): () => void;
}

interface ChatHeartbeatProviderDependencies {
  jobChanges?: AgentJobChangeSource;
  jobHeartbeats?: ChatHeartbeatJobRecordStore;
  records?: ChatHeartbeatRecordStore;
  getJob?: (jobId: string) => Promise<AgentJob | undefined>;
  hasRunningChildren?: (jobId: string, taskIndex: number) => Promise<boolean>;
  taskForThread?: (threadId: string) => Promise<ChatHeartbeatThreadTask | null>;
  noticeBuilder?: HeartbeatNoticeBuilder;
  now?: () => number;
}

/** Desktop main's composition root for the shared chat and delegated-task authority. */
export class ChatHeartbeatServiceProvider {
  private readonly authority: ChatHeartbeatAuthority;
  private readonly jobHeartbeats: ChatHeartbeatJobRecordStore;
  private readonly getJob: (jobId: string) => Promise<AgentJob | undefined>;
  private readonly taskForThread: (threadId: string) => Promise<ChatHeartbeatThreadTask | null>;
  private readonly now: () => number;
  private subscription?: Promise<void>;

  constructor(private readonly deps: ChatHeartbeatProviderDependencies = {}) {
    this.jobHeartbeats = deps.jobHeartbeats ?? new ChatHeartbeatJobRepository(postgresClient);
    this.getJob = deps.getJob ?? (async(jobId) => (await import('../../tools/agents/jobRegistry')).getJob(jobId));
    this.taskForThread = deps.taskForThread ?? (async(threadId) =>
      (await import('./AgentJobServiceProvider')).agentJobProvider.messaging.taskForThread(threadId));
    this.now = deps.now ?? Date.now;
    const delivery = new ChatHeartbeatDeliveryService({
      getJob: this.getJob,
      hasRunningChildren: deps.hasRunningChildren ?? (async(jobId, taskIndex) =>
        (await import('./AgentJobServiceProvider')).agentJobProvider.children.hasRunningChildren(jobId, taskIndex)),
      wakeParkedAgent: async(channel, threadId, message, agentId, metadata, options) => {
        const { getBackendGraphWebSocketService } = await import('../../services/BackendGraphWebSocketService');
        return getBackendGraphWebSocketService().wakeParkedAgent(channel, threadId, message, agentId, metadata, options);
      },
      wakeChat: async(channel, threadId, message, intervalMinutes, options) => {
        const { getBackendGraphWebSocketService } = await import('../../services/BackendGraphWebSocketService');
        return getBackendGraphWebSocketService().wakeChatHeartbeat(channel, threadId, message, intervalMinutes, options);
      },
      send: (channel, message) => getWebSocketClientService().send(channel, message),
      now: this.now,
    });
    this.authority = new ChatHeartbeatAuthority(deps.records ?? new ChatHeartbeatRepository(postgresClient), {
      now: this.now,
      setActive: (id, active) => {
        if (active) acquireChatActivity(`chat-heartbeat:${ id }`);
        else releaseChatActivity(`chat-heartbeat:${ id }`);
      },
      isBusy: id => BackendGraphWebSocketService.isThreadExecutionOwned(id),
      deliver: delivery.deliver.bind(delivery),
      pendingWait: async({ jobId, taskIndex }) =>
        Boolean(await (await import('../../services/AgentWaitServices')).agentWaitProvider.repository.pending(jobId, taskIndex)),
      legacy: () => this.legacyRecords(),
    }, deps.noticeBuilder);
  }

  scheduler(): ChatHeartbeatAuthority {
    return this.authority;
  }

  async route(threadId: string, channel: string): Promise<ChatHeartbeatRoute> {
    let task: ChatHeartbeatThreadTask | null;
    try {
      task = await this.taskForThread(threadId);
    } catch {
      // The caller's authenticated thread remains valid when an older task link
      // cannot be read. Fall back to that same thread, never another job/task.
      console.warn('[ChatHeartbeat] could not confirm task membership; using the caller thread route');
      return { channel };
    }
    if (!task || !this.isOpen(task.jobStatus) || !this.isTaskOpenStatus(task.taskStatus)) return { channel };
    let job: AgentJob | undefined;
    try {
      job = await this.getJob(task.jobId);
    } catch {
      console.warn('[ChatHeartbeat] could not confirm the task job; using the caller thread route');
      return { channel };
    }
    const jobTask = job?.tasks[task.taskIndex];
    if (!job || jobTask?.threadId !== threadId || !this.isOpen(job.status) || !this.isNonterminalTask(jobTask)) return { channel };
    // Only a currently-open, exact thread membership gets the delegated wake
    // path. A historical or incomplete link never sends to that stale job.
    return { channel: job.parentChannel || channel, target: { jobId: task.jobId, taskIndex: task.taskIndex } };
  }

  async ensureJobLifecycleSubscription(): Promise<void> {
    this.subscription ??= (async() => {
      const source = this.deps.jobChanges ?? (await import('./AgentJobServiceProvider')).agentJobProvider.states;
      source.onJobChange((before, after) => this.settleTasks(before, after)
        .catch(error => console.warn('[ChatHeartbeat] could not settle task heartbeat:', error)));
    })().catch(error => { this.subscription = undefined; throw error });
    return this.subscription;
  }

  async rehydrateJobHeartbeats(): Promise<void> {
    try {
      await this.ensureJobLifecycleSubscription();
      await this.authority.hydrate();
    } catch (error) {
      console.warn('[ChatHeartbeat] could not recover schedules:', error);
    }
  }

  private async settleTasks(before: AgentJob, after: AgentJob): Promise<void> {
    await Promise.all(before.tasks.map(async(task, index) => {
      if (!task.threadId || !this.isNonterminalTask(task)) return;
      if (this.isOpen(after.status) && this.isNonterminalTask(after.tasks[index])
          && after.tasks[index]?.threadId === task.threadId) return;
      await this.authority.settle(task.threadId, { jobId: before.jobId, taskIndex: index });
    }));
  }

  private async legacyRecords(): Promise<ChatHeartbeatRecord[]> {
    await this.ensureJobLifecycleSubscription();
    const records: ChatHeartbeatRecord[] = [];
    const byThread = new Map<string, number>();
    const legacy = await this.jobHeartbeats.all();
    // Older delegated records encoded the former automatic six-hour cutoff as a deadline.
    const legacyAutoExpiryMs = 6 * 60 * 60_000;
    const now = this.now();
    for (const row of legacy) byThread.set(row.threadId, (byThread.get(row.threadId) ?? 0) + 1);
    // Only a durable, unambiguous, exact task snapshot is trusted. Browser
    // caches have no authoritative history and cannot distinguish stale ON.
    for (const row of legacy) {
      const legacyAutoExpiry = row.expiresAt === row.startedAt + legacyAutoExpiryMs;
      if (byThread.get(row.threadId) !== 1 || !Number.isFinite(row.startedAt)
          || !Number.isFinite(row.expiresAt) || row.startedAt > now
          || (row.expiresAt <= now && !legacyAutoExpiry)) continue;
      const job = await this.getJob(row.jobId).catch(error => {
        console.warn('[ChatHeartbeat] legacy task lookup failed:', error);
        return undefined;
      });
      if (!job || job.tasks[row.taskIndex]?.threadId !== row.threadId
          || !this.isOpen(job.status) || !this.isNonterminalTask(job.tasks[row.taskIndex])) continue;
      const config = normalizeChatHeartbeatConfig({ ...row.config, setBy: row.setBy });
      if (config.intervalMinutes === null) continue;
      records.push({
        ...config, threadId: row.threadId, channel: job.parentChannel || row.channel || 'sulla-desktop',
        target: { jobId: row.jobId, taskIndex: row.taskIndex }, enabled: true, intervalMinutes: config.intervalMinutes,
        startedAt: row.startedAt, expiresAt: legacyAutoExpiry ? null : row.expiresAt,
        nextAt: now + config.intervalMinutes * 60_000,
        pending: false, revision: 1, actor: row.setBy, changedAt: row.startedAt,
      });
    }
    return records;
  }

  private isOpen(status?: string): boolean {
    return status === 'running' || status === 'parked';
  }

  private isTaskOpenStatus(status?: string): boolean {
    return status === 'queued' || status === 'running' || status === 'parked' || status === 'blocked';
  }

  private isNonterminalTask(task?: AgentJob['tasks'][number]): boolean {
    if (!task) return false;
    return task.status === 'queued' || task.status === 'running' || task.status === 'parked'
      || (task.status === 'blocked' && !task.returnedAt && !task.finishedAt);
  }
}
export const chatHeartbeatProvider = new ChatHeartbeatServiceProvider();
