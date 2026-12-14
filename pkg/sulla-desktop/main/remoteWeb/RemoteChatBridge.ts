// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

import { stripProtocolTags } from '@pkg/agent/utils/stripProtocolTags';
import type {
  RemoteChatMessage,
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
  appendUserMessage?(ids: string[], msg: RemoteChatMessage): Promise<void>;
  updateTitle(id: string, title: string): Promise<void>;
  isReady(): boolean;
}

export interface RemoteDecisionBroker {
  listPending(): Promise<RemotePendingDecision[]>;
  resolve(input: {
    id:             string;
    conversationId: string;
    action:         'approved' | 'denied' | 'answered';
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
  | { type: 'chat.done'; threadId: string; content: string }
  | { type: 'chat.stopped'; threadId: string }
  | { type: 'decision.pending'; decision: RemotePendingDecision }
  | { type: 'decision.resolved'; id: string; conversationId: string };

const MAX_LIVE_MESSAGES_PER_THREAD = 60;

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
  private readonly liveBufferByThread = new Map<string, RemoteChatMessage[]>();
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
      () => this.decisions.listPending(),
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
    threadId:  string;
    running:   boolean;
    streaming: string;
    messages:  RemoteChatMessage[];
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
      threadId:  canonicalBackend,
      running:   this.runningThreads.has(canonicalBackend),
      streaming: this.streamByThread.get(canonicalBackend) ?? '',
      messages:  merged,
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
    const isInject = Boolean(input.inject && this.runningThreads.has(threadId));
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
    this.runningThreads.add(threadId);
    this.sleepHold.acquire(`remote-web:${ threadId }`);
    this.emit({ type: 'chat.message', threadId, message: userMessage });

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
    this.clearRun(canonical);
    this.emit({ type: 'chat.stopped', threadId: canonical });
  }

  async listPendingDecisions(): Promise<RemotePendingDecision[]> {
    return this.decisions.listPending();
  }

  async resolveDecision(input: {
    id:             string;
    conversationId: string;
    action:         'approved' | 'denied' | 'answered';
    answers?:       Array<{ question?: string; selected: string[] }>;
  }): Promise<{ accepted: boolean; reason?: string }> {
    const result = await this.decisions.resolve(input);
    if (result.accepted) {
      this.emit({ type: 'decision.resolved', id: input.id, conversationId: input.conversationId });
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

    if (msg.type === 'transfer_data' && data.content === 'graph_execution_complete') {
      const trailing = this.streamByThread.get(threadId) ?? '';
      const finalText = this.lastFinalByThread.get(threadId) ?? trailing;
      if (trailing && trailing.trim() && trailing.trim() !== this.lastFinalByThread.get(threadId)?.trim()) {
        this.commitAssistantMessage(threadId, trailing);
      }
      this.clearRun(threadId);
      this.emit({ type: 'chat.done', threadId, content: finalText });
      return;
    }

    if (msg.type !== 'assistant_message') return;
    const kind = typeof data.kind === 'string' ? data.kind : '';

    if (kind === 'tool_approval' || kind === 'tool_question') {
      const decision = this.extractDecision(threadId, kind, data);
      if (decision) this.emit({ type: 'decision.pending', decision });
      return;
    }

    if (kind === 'streaming_complete') {
      const seg = this.streamByThread.get(threadId);
      if (seg && seg.trim()) this.commitAssistantMessage(threadId, seg);
      return;
    }

    const rawContent = typeof data.content === 'string' ? data.content : '';
    const cleaned = stripProtocolTags(rawContent);
    if (!cleaned) return;

    if (kind === 'thinking') {
      this.runningThreads.add(threadId);
      this.emit({ type: 'chat.activity', threadId, message: cleaned });
      return;
    }

    if (kind === 'streaming') {
      this.runningThreads.add(threadId);
      if (this.streamByThread.get(threadId) === cleaned) return;
      this.streamByThread.set(threadId, cleaned);
      this.emit({ type: 'chat.stream', threadId, delta: cleaned });
      return;
    }

    if (kind === 'progress' || kind === '') {
      if (cleaned.trim() === this.lastFinalByThread.get(threadId)?.trim()) {
        this.streamByThread.delete(threadId);
        return;
      }
      this.commitAssistantMessage(threadId, cleaned);
    }
  }

  private commitAssistantMessage(threadId: string, text: string): void {
    this.streamByThread.delete(threadId);
    this.lastFinalByThread.set(threadId, text);
    const message: RemoteChatMessage = {
      id:        `rasst_${ Date.now() }_${ crypto.randomBytes(3).toString('hex') }`,
      role:      'assistant',
      kind:      'sulla',
      content:   text,
      createdAt: Date.now(),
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

  private pushLiveMessage(threadId: string, msg: RemoteChatMessage): void {
    const list = this.liveBufferByThread.get(threadId) ?? [];
    list.push(msg);
    if (list.length > MAX_LIVE_MESSAGES_PER_THREAD) list.splice(0, list.length - MAX_LIVE_MESSAGES_PER_THREAD);
    this.liveBufferByThread.set(threadId, list);
  }

  private mergeMessages(persisted: RemoteChatMessage[], live: RemoteChatMessage[]): RemoteChatMessage[] {
    if (!live.length) return persisted;
    const merged = [...persisted];
    const recentFingerprints = new Set(persisted.slice(-15).map(m => `${ m.role }|${ m.content.trim() }`));
    for (const item of live) {
      const fp = `${ item.role }|${ item.content.trim() }`;
      if (recentFingerprints.has(fp)) continue;
      recentFingerprints.add(fp);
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
