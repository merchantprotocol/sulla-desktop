// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import { stripProtocolTags } from '@pkg/agent/utils/stripProtocolTags';
import type {
  RemoteChatMessage,
  RemoteChatDoneEvent,
  RemoteChatErrorEvent,
  RemoteChatTabSummary,
  RemotePendingDecision,
} from '@pkg/shared/remoteAccess';

import type { RemoteTabRegistry } from './RemoteTabRegistry';
import { RemoteThreadStateEnricher, type RemoteThreadActivityProvider } from './RemoteThreadStateEnricher';

export type { RemoteThreadActivityProvider };

export const DESKTOP_CHAT_CHANNEL = 'sulla-desktop';

export interface RemoteAgentChannel {
  connect(channel: string): void;
  onMessage(channel: string, handler: (msg: { type: string; data?: unknown }) => void): void;
  send(channel: string, payload: Record<string, unknown>): void;
  isConnected?(channel: string): boolean;
}

export interface RemoteHistoryStore {
  listRecentChats(limit: number): Promise<Array<{
    id:            string;
    threadId:      string;
    tabId:         string;
    title:         string;
    status:        string;
    lastActiveAt:  string;
    messageCount:  number;
    pinned:        boolean;
  }>>;
  loadThreadMessages(ids: string[], limit: number): Promise<RemoteChatMessage[]>;
  getLatestUserMessageTimestamp?(ids: string[]): Promise<number>;
  appendUserMessage?(ids: string[], msg: RemoteChatMessage): Promise<void>;
  updateTitle(id: string, title: string): Promise<void>;
  isReady(): boolean;
}

export interface RemoteDecisionBroker {
  listPending(): Promise<RemotePendingDecision[]>;
  resolve(input: {
    id:             string;
    conversationId: string;
    action:         'approved' | 'denied' | 'answered' | 'deferred';
    answers?:       Array<{ question?: string; selected: string[] }>;
  }): Promise<{ accepted: boolean; reason?: string }>;
}

export interface RemoteAgentsCatalog {
  listAgents(): Promise<Array<{ id: string; name: string }>>;
}

export interface RemoteSleepHold {
  acquire(key: string): void;
  release(key: string): void;
}

export type RemoteChatEvent =
  | { type: 'chat.stream'; threadId: string; delta: string }
  | { type: 'chat.activity'; threadId: string; message: string }
  | { type: 'chat.message'; threadId: string; message: RemoteChatMessage }
  | { type: 'chat.tool'; threadId: string; toolName: string; status: 'running' | 'success' | 'failed'; error?: string }
  | RemoteChatDoneEvent
  | RemoteChatErrorEvent
  | { type: 'chat.status'; threadId: string; statusReport: string }
  | { type: 'decision.pending'; decision: RemotePendingDecision }
  | { type: 'decision.resolved'; id: string; conversationId: string }
  | { type: 'decision.deferred'; id: string; conversationId: string };

type RemoteChatErrorCode = 'error' | 'aborted' | 'run_failed';

const MAX_LIVE_MESSAGES_PER_THREAD = 120;
const FINISHED_REMOTE_RUN_TTL_MS = 5 * 60_000;
const BARE_TERMINAL_DEDUPE_MS = 5_000;

interface AcceptedRemoteRun {
  runId:          string;
  messageId:      string;
  conversationId: string;
  finishedAt?:    number;
}

/**
 * Bridges remote PWA clients to Sulla's local `sulla-desktop` agent channel,
 * Postgres thread transcripts, and pending approval/question decisions.
 */
export class RemoteChatBridge {
  private bridged = false;
  private readonly emitter = new EventEmitter();
  private readonly runningThreads = new Set<string>();
  private readonly streamByThread = new Map<string, string>();
  private readonly lastFinalByThread = new Map<string, string>();
  private readonly statusReportByThread = new Map<string, string>();
  private readonly liveBufferByThread = new Map<string, RemoteChatMessage[]>();
  private readonly acceptedRunsByThread = new Map<string, Map<string, AcceptedRemoteRun>>();
  /** Thread id -> time a bare (no accepted run) terminal event was sent; one per Desktop run. */
  private readonly bareTerminalSentAt = new Map<string, number>();
  private readonly enricher: RemoteThreadStateEnricher;

  constructor(
    private readonly channel: () => RemoteAgentChannel,
    private readonly history: RemoteHistoryStore,
    private readonly decisions: RemoteDecisionBroker,
    private readonly agents: RemoteAgentsCatalog,
    private readonly tabs: RemoteTabRegistry,
    private readonly sleepHold: RemoteSleepHold,
    activity?: RemoteThreadActivityProvider,
  ) {
    this.enricher = new RemoteThreadStateEnricher(
      () => this.listPendingDecisions(),
      () => this.runningThreads,
      activity,
    );
  }

  ensureStarted(): void {
    if (this.bridged) return;
    this.bridged = true;
    const ch = this.channel();
    ch.connect(DESKTOP_CHAT_CHANNEL);
    ch.onMessage(DESKTOP_CHAT_CHANNEL, msg => this.handleChannelMessage(msg));
  }

  onEvent(listener: (event: RemoteChatEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => { this.emitter.off('event', listener); };
  }

  getRunningThreadIds(): ReadonlySet<string> {
    return this.runningThreads;
  }

  async enrichTabs(tabs: RemoteChatTabSummary[]): Promise<RemoteChatTabSummary[]> {
    return this.enricher.enrich(tabs);
  }

  isWsHubConnected(): boolean {
    try {
      const ch = this.channel();
      return typeof ch.isConnected === 'function' ? ch.isConnected(DESKTOP_CHAT_CHANNEL) : this.bridged;
    } catch {
      return false;
    }
  }

  isPostgresReady(): boolean {
    return this.history.isReady();
  }

  async listRecentThreads(limit = 40) {
    return this.history.listRecentChats(Math.min(Math.max(limit, 1), 100));
  }

  async listAgents() {
    return this.agents.listAgents();
  }

  async getThreadMessages(threadId: string, limit = 400): Promise<{
    threadId:     string;
    running:      boolean;
    streaming:    string;
    statusReport: string;
    messages:     RemoteChatMessage[];
  }> {
    const tab = this.tabs.findByThreadId(threadId) ?? this.tabs.findByTabId(threadId);
    const candidateIds = [...new Set([
      tab?.chatThreadId,
      tab?.backendThreadId,
      tab?.tabId,
      threadId,
    ].filter((v): v is string => typeof v === 'string' && v.length > 0))];

    const persisted = await this.history.loadThreadMessages(candidateIds, Math.min(Math.max(limit, 1), 500));
    const canonicalBackend = tab?.backendThreadId || threadId;
    const live = this.liveBufferByThread.get(canonicalBackend) ?? [];

    const merged = this.mergeMessages(persisted, live);
    return {
      threadId:     canonicalBackend,
      running:      this.runningThreads.has(canonicalBackend),
      streaming:    this.streamByThread.get(canonicalBackend) ?? '',
      statusReport: this.statusReportByThread.get(canonicalBackend) ?? '',
      messages:     merged,
    };
  }

  async sendMessage(input: {
    threadId: string;
    content:  string;
    agentId?: string;
    inject?:  boolean;
  }): Promise<{ messageId: string; threadId: string; injected: boolean }> {
    this.ensureStarted();
    const text = input.content.trim();
    if (!text) throw new Error('Message content is required');
    const tab = this.tabs.findByThreadId(input.threadId) ?? this.tabs.findByTabId(input.threadId);
    const threadId = tab?.backendThreadId || input.threadId.trim();
    if (!threadId) throw new Error('Thread ID is required');

    const messageId = `rmsg_${ Date.now() }_${ crypto.randomBytes(4).toString('hex') }`;
    const isInject = Boolean(input.inject && (this.runningThreads.has(threadId) || tab?.running));
    const userMessage: RemoteChatMessage = {
      id:        messageId,
      role:      'user',
      kind:      'user',
      content:   text,
      createdAt: Date.now(),
    };
    this.pushLiveMessage(threadId, userMessage);
    const persistIds = [threadId, tab?.chatThreadId, tab?.tabId].filter((v): v is string => Boolean(v));
    await this.history.appendUserMessage?.(persistIds, userMessage).catch(() => undefined);
    this.bareTerminalSentAt.delete(threadId);
    this.runningThreads.add(threadId);
    this.sleepHold.acquire(`remote-web:${ threadId }`);
    this.emit({ type: 'chat.message', threadId, message: userMessage });

    this.clearFinishedRunsForThread(threadId);
    const run: AcceptedRemoteRun = { runId: messageId, messageId, conversationId: threadId };
    const threadRuns = this.acceptedRunsByThread.get(threadId) ?? new Map<string, AcceptedRemoteRun>();
    threadRuns.set(run.runId, run);
    this.acceptedRunsByThread.set(threadId, threadRuns);
    try {
      this.channel().send(DESKTOP_CHAT_CHANNEL, {
        type: isInject ? 'inject_message' : 'user_message',
        data: {
          content:  text,
          threadId,
          metadata: {
            source:      'remote-web',
            inputSource: 'keyboard',
            threadId,
            ...(input.agentId ? { agentId: input.agentId } : {}),
          },
        },
        timestamp: Date.now(),
      });
    } catch (error) {
      threadRuns.delete(run.runId);
      if (threadRuns.size === 0) {
        this.acceptedRunsByThread.delete(threadId);
        this.clearRun(threadId);
      }
      throw error;
    }

    return { messageId, threadId, injected: isInject };
  }

  stopRun(threadId: string): void {
    this.ensureStarted();
    const tab = this.tabs.findByThreadId(threadId) ?? this.tabs.findByTabId(threadId);
    const canonical = tab?.backendThreadId || threadId.trim();
    if (!canonical) return;
    this.channel().send(DESKTOP_CHAT_CHANNEL, {
      type:      'stop_run',
      data:      { threadId: canonical },
      timestamp: Date.now(),
    });
    this.finishAcceptedRuns(canonical, 'aborted', 'Run was stopped by the remote client.');
    this.clearRun(canonical);
  }

  async listPendingDecisions(): Promise<RemotePendingDecision[]> {
    const pending = await this.decisions.listPending();
    const persistedTsCache = new Map<string, number>();
    const kept: RemotePendingDecision[] = [];

    for (const decision of pending) {
      if (decision.kind !== 'question' || !decision.createdAtMs) {
        kept.push(decision);
        continue;
      }

      const tab = this.tabs.findByThreadId(decision.conversationId)
        ?? (decision.displayConversationId ? this.tabs.findByThreadId(decision.displayConversationId) : undefined)
        ?? this.tabs.findByTabId(decision.conversationId)
        ?? (decision.displayConversationId ? this.tabs.findByTabId(decision.displayConversationId) : undefined);

      const ids = [...new Set([
        decision.conversationId,
        decision.displayConversationId,
        tab?.backendThreadId,
        tab?.chatThreadId,
        tab?.tabId,
      ].filter((v): v is string => typeof v === 'string' && v.length > 0))];

      const liveUserMs = ids.reduce((best, id) => {
        const list = this.liveBufferByThread.get(id) ?? [];
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].role === 'user') return Math.max(best, Number(list[i].createdAt || 0));
        }
        return best;
      }, 0);

      let persistedUserMs = 0;
      if (typeof this.history.getLatestUserMessageTimestamp === 'function' && ids.length > 0) {
        const cacheKey = [...ids].sort().join('|');
        const cached = persistedTsCache.get(cacheKey);
        if (cached !== undefined) {
          persistedUserMs = cached;
        } else {
          persistedUserMs = await this.history.getLatestUserMessageTimestamp(ids).catch(() => 0);
          persistedTsCache.set(cacheKey, persistedUserMs);
        }
      }

      const latestUserMs = Math.max(liveUserMs, persistedUserMs);
      if (!(latestUserMs > 0 && decision.createdAtMs < latestUserMs)) {
        kept.push(decision);
      }
    }

    return kept;
  }

  async resolveDecision(input: {
    id:             string;
    conversationId: string;
    action:         'approved' | 'denied' | 'answered' | 'deferred';
    answers?:       Array<{ question?: string; selected: string[] }>;
  }): Promise<{ accepted: boolean; reason?: string }> {
    const result = await this.decisions.resolve(input);
    if (result.accepted) {
      const event = { id: input.id, conversationId: input.conversationId };
      this.emit(input.action === 'deferred'
        ? { type: 'decision.deferred', ...event }
        : { type: 'decision.resolved', ...event });
    }
    return result;
  }

  async renameThread(id: string, title: string): Promise<void> {
    await this.history.updateTitle(id, title);
  }

  dispose(): void {
    for (const threadId of [...this.runningThreads]) {
      this.sleepHold.release(`remote-web:${ threadId }`);
    }
    this.runningThreads.clear();
    this.acceptedRunsByThread.clear();
  }

  private handleChannelMessage(msg: { type: string; data?: unknown }): void {
    const data = (msg.data && typeof msg.data === 'object') ? (msg.data as Record<string, any>) : {};
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : (typeof data.threadId === 'string' ? data.threadId : '');
    if (!threadId) return;

    if (msg.type === 'progress' && (data.phase === 'tool_call' || data.phase === 'tool_result')) {
      const status = data.phase === 'tool_call' ? 'running' : data.success === false ? 'failed' : 'success';
      this.emit({
        type:     'chat.tool',
        threadId,
        toolName: String(data.toolName || 'Tool'),
        status,
        error:    typeof data.error === 'string' ? data.error : undefined,
      });
      return;
    }

    if (msg.type === 'assistant_message' && data.kind === 'error') {
      this.finishAcceptedRuns(threadId, 'error', this.messageText(data.content) || 'The run failed.', 'run_failed');
      this.clearRun(threadId);
      return;
    }

    if (msg.type === 'transfer_data' && data.content === 'graph_execution_aborted') {
      const reason = this.messageText(data.stopReason);
      const message = reason === 'stopped' ? 'Run was stopped.' : reason === 'interrupted' ? 'Run was interrupted.' : reason || 'The run was aborted.';
      this.finishAcceptedRuns(threadId, 'aborted', message, 'aborted');
      this.clearRun(threadId);
      return;
    }

    if (msg.type === 'transfer_data' && data.content === 'graph_execution_complete') {
      const trailing = this.streamByThread.get(threadId) ?? '';
      const finalText = this.lastFinalByThread.get(threadId) ?? trailing;
      const stopReason = typeof data.stopReason === 'string' ? data.stopReason : '';
      if (stopReason === 'error') {
        this.finishAcceptedRuns(threadId, 'error', 'The run failed before it could complete.', 'run_failed');
        this.clearRun(threadId);
        return;
      }
      if (trailing && trailing.trim() && trailing.trim() !== this.lastFinalByThread.get(threadId)?.trim()) {
        this.commitAssistantMessage(threadId, trailing);
      }
      this.finishAcceptedRuns(threadId, 'done', finalText);
      this.clearRun(threadId);
      return;
    }

    if (msg.type !== 'assistant_message') return;
    const kind = typeof data.kind === 'string' ? data.kind : '';
    const actKind = typeof data.activity?.kind === 'string' ? data.activity.kind : '';

    if (kind === 'status_report' || actKind === 'status_report') {
      const clear = data.clearStatusReport === true;
      const report = clear ? '' : stripProtocolTags(typeof data.content === 'string' ? data.content : '');
      if (report) this.statusReportByThread.set(threadId, report);
      else this.statusReportByThread.delete(threadId);
      this.emit({ type: 'chat.status', threadId, statusReport: report });
      return;
    }

    if (kind === 'tool_approval' || kind === 'tool_question') {
      const decision = this.extractDecision(threadId, kind, data);
      if (decision) this.emit({ type: 'decision.pending', decision });
      return;
    }

    if (kind === 'streaming_complete') {
      const seg = this.streamByThread.get(threadId);
      if (seg && seg.trim()) {
        const agentReporting = data.agentReporting === 'brief' || data.agentReporting === 'standard' ? data.agentReporting : undefined;
        const replyDisposition = data.replyDisposition === 'interim' || data.replyDisposition === 'final' ? data.replyDisposition : undefined;
        this.commitAssistantMessage(threadId, seg, { agentReporting, replyDisposition });
      }
      return;
    }

    const rawContent = typeof data.content === 'string' ? data.content : '';
    const cleaned = stripProtocolTags(rawContent);
    if (!cleaned) return;

    if (kind === 'thinking') {
      this.clearFinishedRunsForThread(threadId);
      this.bareTerminalSentAt.delete(threadId);
      this.runningThreads.add(threadId);
      this.emit({ type: 'chat.activity', threadId, message: cleaned });
      return;
    }

    if (kind === 'streaming') {
      this.clearFinishedRunsForThread(threadId);
      this.bareTerminalSentAt.delete(threadId);
      this.runningThreads.add(threadId);
      if (this.streamByThread.get(threadId) === cleaned) return;
      this.streamByThread.set(threadId, cleaned);
      this.emit({ type: 'chat.stream', threadId, delta: cleaned });
      return;
    }

    if (kind === 'progress' || kind === 'text' || kind === 'sulla' || kind === '') {
      if (cleaned.trim() === this.lastFinalByThread.get(threadId)?.trim()) {
        this.streamByThread.delete(threadId);
        return;
      }
      const agentReporting = data.agentReporting === 'brief' || data.agentReporting === 'standard' ? data.agentReporting : undefined;
      const replyDisposition = data.replyDisposition === 'interim' || data.replyDisposition === 'final' ? data.replyDisposition : undefined;
      this.commitAssistantMessage(threadId, cleaned, { agentReporting, replyDisposition });
    }
  }

  private commitAssistantMessage(
    threadId: string,
    text: string,
    meta?: { agentReporting?: 'brief' | 'standard'; replyDisposition?: 'interim' | 'final' },
  ): void {
    this.streamByThread.delete(threadId);
    this.lastFinalByThread.set(threadId, text);
    const message: RemoteChatMessage = {
      id:        `rasst_${ Date.now() }_${ crypto.randomBytes(3).toString('hex') }`,
      role:      'assistant',
      kind:      'sulla',
      content:   text,
      createdAt: Date.now(),
      ...(meta?.agentReporting ? { agentReporting: meta.agentReporting } : {}),
      ...(meta?.replyDisposition ? { replyDisposition: meta.replyDisposition } : {}),
    };
    this.pushLiveMessage(threadId, message);
    this.emit({ type: 'chat.message', threadId, message });
  }

  private clearRun(threadId: string): void {
    this.runningThreads.delete(threadId);
    this.streamByThread.delete(threadId);
    this.lastFinalByThread.delete(threadId);
    this.sleepHold.release(`remote-web:${ threadId }`);
  }

  private finishAcceptedRuns(
    threadId: string,
    outcome: 'done' | 'error' | 'aborted',
    value: string,
    code: RemoteChatErrorCode = outcome === 'done' ? 'error' : outcome,
  ): void {
    this.pruneFinishedRuns();
    const runs = this.acceptedRunsByThread.get(threadId);
    if (!runs?.size) {
      const sentAt = this.bareTerminalSentAt.get(threadId);
      if (sentAt !== undefined && Date.now() - sentAt < BARE_TERMINAL_DEDUPE_MS) return;
      this.bareTerminalSentAt.set(threadId, Date.now());
      if (outcome === 'done') {
        this.emit({ type: 'chat.done', conversationId: threadId, threadId, content: value });
      } else {
        this.emit({ type: 'chat.error', conversationId: threadId, threadId, code, message: value });
      }
      return;
    }
    const activeRuns = [...runs.values()].filter(run => run.finishedAt === undefined);
    if (!activeRuns.length) return;
    for (const run of activeRuns) {
      run.finishedAt = Date.now();
      if (outcome === 'done') {
        this.emit({ type: 'chat.done', ...run, threadId, content: value });
      } else {
        this.pushLiveMessage(threadId, {
          id:        `rlive_error_${ run.runId }`,
          role:      'system',
          kind:      'error',
          content:   value,
          createdAt: Date.now(),
        });
        this.emit({ type: 'chat.error', ...run, threadId, code, message: value });
      }
    }
  }

  private clearFinishedRunsForThread(threadId: string): void {
    const runs = this.acceptedRunsByThread.get(threadId);
    if (!runs) return;
    for (const [runId, run] of runs) {
      if (run.finishedAt !== undefined) runs.delete(runId);
    }
    if (runs.size === 0) this.acceptedRunsByThread.delete(threadId);
  }

  private pruneFinishedRuns(): void {
    const expiredAt = Date.now() - FINISHED_REMOTE_RUN_TTL_MS;
    for (const [threadId, runs] of this.acceptedRunsByThread) {
      for (const [runId, run] of runs) {
        if (run.finishedAt !== undefined && run.finishedAt <= expiredAt) runs.delete(runId);
      }
      if (runs.size === 0) this.acceptedRunsByThread.delete(threadId);
    }
  }

  private messageText(value: unknown): string {
    return typeof value === 'string' ? stripProtocolTags(value).trim() : '';
  }

  private pushLiveMessage(threadId: string, msg: RemoteChatMessage): void {
    const list = this.liveBufferByThread.get(threadId) ?? [];
    list.push(msg);
    if (list.length > MAX_LIVE_MESSAGES_PER_THREAD) list.splice(0, list.length - MAX_LIVE_MESSAGES_PER_THREAD);
    this.liveBufferByThread.set(threadId, list);
  }

  private mergeMessages(persisted: RemoteChatMessage[], live: RemoteChatMessage[]): RemoteChatMessage[] {
    if (!live.length) return persisted;
    const merged = [...persisted];
    const seenIds = new Set<string>();
    const seenByFp = new Map<string, number[]>();
    const record = (m: RemoteChatMessage): void => {
      if (m.id) seenIds.add(m.id);
      const text = m.content.trim();
      if (!text) return;
      const fp = `${ m.role }|${ text }`;
      const list = seenByFp.get(fp) ?? [];
      list.push(Number(m.createdAt || 0));
      seenByFp.set(fp, list);
    };
    for (const m of persisted) record(m);
    for (const item of live) {
      if (item.id && seenIds.has(item.id)) continue;
      const text = item.content.trim();
      if (!text) continue;
      const fp = `${ item.role }|${ text }`;
      const prevTimes = seenByFp.get(fp);
      const ts = Number(item.createdAt || 0);
      const windowMs = item.role === 'user' ? 10_000 : 15 * 60_000;
      if (prevTimes?.some(t => !ts || !t || Math.abs(ts - t) < windowMs)) continue;
      record(item);
      merged.push(item);
    }
    return merged;
  }

  private extractDecision(threadId: string, kind: string, data: Record<string, any>): RemotePendingDecision | null {
    if (kind === 'tool_approval' && data.toolApproval?.approvalId) {
      return {
        id:          String(data.toolApproval.approvalId),
        kind:        'approval',
        conversationId: threadId,
        title:       String(data.toolApproval.toolName || data.headline || 'Tool approval required'),
        description: String(data.toolApproval.description || data.content || ''),
      };
    }
    if (kind === 'tool_question' && data.toolQuestion?.questionId) {
      return {
        id:             String(data.toolQuestion.questionId),
        kind:           'question',
        conversationId: threadId,
        title:          String(data.headline || 'Sulla has a question'),
        description:    String(data.content || ''),
        questions:      Array.isArray(data.toolQuestion.questions) ? data.toolQuestion.questions : [],
      };
    }
    return null;
  }

  private emit(event: RemoteChatEvent): void { this.emitter.emit('event', event); }
}
