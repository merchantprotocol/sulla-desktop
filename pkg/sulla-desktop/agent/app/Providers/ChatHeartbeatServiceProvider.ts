// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import {
  ChatHeartbeatAuthority, type ChatHeartbeatJobState, type ChatHeartbeatRoute, type ChatHeartbeatThreadState,
} from '../../services/ChatHeartbeatAuthority';
import { ChatHeartbeatAdminService } from '../../services/ChatHeartbeatAdminService';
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
  /** Conversation-history lookup for chat labels and closed/deleted chats. */
  conversationForThread?: (threadId: string) => Promise<{ title?: string | null; closed: boolean } | null>;
  noticeBuilder?: HeartbeatNoticeBuilder;
  now?: () => number;
}

/** Desktop main's composition root for the shared chat and delegated-task authority. */
export class ChatHeartbeatServiceProvider {
  private readonly authority: ChatHeartbeatAuthority;
  private readonly adminService: ChatHeartbeatAdminService;
  private readonly conversationForThread: (threadId: string) => Promise<{ title?: string | null; closed: boolean } | null>;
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
    this.conversationForThread = deps.conversationForThread ?? (async(threadId) => {
      const { ConversationHistoryModel } = await import('../../database/models/ConversationHistoryModel');
      const row = await ConversationHistoryModel.getByThread(threadId) ?? await ConversationHistoryModel.getById(threadId);
      if (!row) return null;
      const deleted = Boolean((row as { deleted_at?: string | null }).deleted_at);
      if (deleted || row.archived === true) return { title: row.title ?? null, closed: true };
      // A reopened thread gets its own row, so it is closed only when no live row for it is still open.
      const live = row.thread_id ? await ConversationHistoryModel.listByThread(row.thread_id) : [row];
      const open = live.some(entry => entry.status !== 'closed' && entry.archived !== true);
      return { title: row.title ?? null, closed: !open };
    });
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
      jobState: (jobId, taskIndex, threadId) => this.jobState(jobId, taskIndex, threadId),
      threadState: threadId => this.threadState(threadId),
    }, deps.noticeBuilder);
    this.adminService = new ChatHeartbeatAdminService(this.authority, {
      ready: () => this.ensureJobLifecycleSubscription().catch(error => console.warn('[ChatHeartbeat] lifecycle subscription failed:', error)),
      labelFor: async(threadId) => (await this.conversationForThread(threadId).catch(() => null))?.title ?? null,
    });
  }

  scheduler(): ChatHeartbeatAuthority {
    return this.authority;
  }

  /** Live Agents entry point: list every running heartbeat and turn one off. */
  admin(): ChatHeartbeatAdminService {
    return this.adminService;
  }

  /** A chat/tab conversation was closed or deleted; its heartbeat ends with it. */
  async conversationClosed(threadIds: Array<string | null | undefined>): Promise<void> {
    for (const threadId of new Set(threadIds.filter((id): id is string => typeof id === 'string' && !!id.trim()))) {
      await this.authority.clear(threadId, 'chat_closed')
        .catch(error => console.warn(`[ChatHeartbeat] could not clear heartbeat for closed chat ${ threadId }:`, error));
    }
  }

  private async jobState(jobId: string, taskIndex?: number, threadId?: string): Promise<ChatHeartbeatJobState> {
    const job = await this.getJob(jobId);
    if (!job) return 'missing';
    if (taskIndex === undefined) return this.isOpen(job.status) ? 'open' : 'terminal';
    const task = job.tasks[taskIndex];
    if (!task || (threadId && task.threadId !== threadId)) return 'missing';
    return this.isOpen(job.status) && this.isNonterminalTask(task) ? 'open' : 'terminal';
  }

  private async threadState(threadId: string): Promise<ChatHeartbeatThreadState> {
    const task = await this.taskForThread(threadId);
    if (task) {
      const open = this.isOpen(task.jobStatus) && this.isTaskOpenStatus(task.taskStatus);
      return open
        ? { status: 'open', target: { jobId: task.jobId, taskIndex: task.taskIndex }, label: task.label ?? null, agentId: task.agentId ?? null }
        : { status: 'job_ended' };
    }
    const conversation = await this.conversationForThread(threadId);
    if (!conversation) return { status: 'unknown' };
    return { status: conversation.closed ? 'closed' : 'open', label: conversation.title ?? null };
  }

  async route(threadId: string, channel: string): Promise<ChatHeartbeatRoute> {
    // A heartbeat on a job thread must have a live owner, or nothing could ever end it with the job.
    const ownerless = (why: string): ChatHeartbeatRoute => ({
      channel,
      refuse: `This thread belongs to a delegated job task that ${ why }, so a heartbeat here would have no owner to end it. If your task is still running, try again in a moment; otherwise there is nothing to keep alive.`,
    });
    const looksLikeJobThread = threadId.startsWith('spawn-agent-');
    let task: ChatHeartbeatThreadTask | null;
    try {
      task = await this.taskForThread(threadId);
    } catch {
      // The caller's authenticated thread remains valid when an older task link
      // cannot be read. Fall back to that same thread, never another job/task.
      console.warn('[ChatHeartbeat] could not confirm task membership; using the caller thread route');
      return looksLikeJobThread ? ownerless('could not be confirmed right now') : { channel };
    }
    if (!task) return looksLikeJobThread ? ownerless('could not be found') : { channel };
    if (!this.isOpen(task.jobStatus) || !this.isTaskOpenStatus(task.taskStatus)) return ownerless('has already ended');
    let job: AgentJob | undefined;
    try {
      job = await this.getJob(task.jobId);
    } catch {
      console.warn('[ChatHeartbeat] could not confirm the task job; refusing an ownerless job heartbeat');
      return ownerless('could not be confirmed right now');
    }
    const jobTask = job?.tasks[task.taskIndex];
    if (!job || jobTask?.threadId !== threadId || !this.isOpen(job.status) || !this.isNonterminalTask(jobTask)) {
      return ownerless('has already ended');
    }
    // Only a currently-open, exact thread membership gets the delegated wake
    // path. A historical or incomplete link never sends to that stale job.
    return {
      channel: job.parentChannel || channel, target: { jobId: task.jobId, taskIndex: task.taskIndex },
      label: jobTask.label || task.label || null, agentId: jobTask.agentId || task.agentId || null,
    };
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
    if (this.isOpen(before.status) && !this.isOpen(after.status)) {
      await this.authority.resolveWatchedJob(after.jobId)
        .catch(error => console.warn('[ChatHeartbeat] could not resolve watched-job heartbeats:', error));
    }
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
