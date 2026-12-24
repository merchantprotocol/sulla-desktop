// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createMessageDispatcher, type DispatchContext, type MessageDispatcher } from '@pkg/agent/database/models/MessageDispatcher';
import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import type { WebSocketMessage } from '@pkg/agent/services/WebSocketClientService';
import type { ChatHeartbeatBeat } from '@pkg/shared/chatHeartbeat';
import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';
import { MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';
import type { Message } from '@pkg/pages/chat/models/Message';
import { MessageWindow } from '@pkg/pages/chat/messages/MessageWindow';
import { A2aCardMarkup } from '@pkg/pages/chat/messages/a2aCardMarkup';

export interface ChatWindowHistoryAppendStore {
  appendMessages(threadId: string, messages: readonly Message[]): Promise<string | null>;
}

export interface ChatWindowHistoryLogger {
  debug(message: string, details?: unknown): void;
  warn(message: string, details?: unknown): void;
}

interface ThreadRuntime {
  dispatcher: MessageDispatcher;
  projector: BackendMessageProjector;
  context: DispatchContext;
  persistedPayloads: Map<string, string>;
  pendingPayloads: Map<string, string>;
  pendingMessages: Map<string, Message>;
  pendingA2aStatuses: Map<string, NonNullable<ChatMessage['a2aDeliveryStatus']>>;
  noHeaderLogged: boolean;
  lastUsedAt: number;
  flushTimer?: ReturnType<typeof setTimeout>;
  flushPromise?: Promise<void>;
}

/** Writes the same projected chat rows independently of renderer subscriptions. */
export class ChatWindowHistoryRecorder {
  private static readonly MAX_RUNTIMES = 50;
  private static readonly IDLE_RUNTIME_TTL_MS = 30 * 60 * 1_000;
  private readonly runtimes = new Map<string, ThreadRuntime>();

  private readonly createProjector: () => BackendMessageProjector;

  constructor(
    private readonly store: ChatWindowHistoryAppendStore,
    projectorFactory: (() => BackendMessageProjector) | BackendMessageProjector = () => new BackendMessageProjector(),
    private readonly logger: ChatWindowHistoryLogger = { debug: () => undefined, warn: () => undefined },
    private readonly createDispatcher: () => MessageDispatcher = createMessageDispatcher,
  ) {
    this.createProjector = typeof projectorFactory === 'function' ? projectorFactory : () => projectorFactory;
  }

  async recordOutbound(channelId: string, input: unknown): Promise<void> {
    const frame = this.readFrame(input);
    if (!frame) return;
    // Restored backend transcripts cannot prove the original UI row identity or kind;
    // this recorder persists live events only and never backfills historical gaps.
    if (frame.type === 'thread_restored') return;
    const threadId = this.threadId(frame);
    if (!threadId) return;

    const runtime = this.runtime(channelId, threadId);
    try {
      runtime.dispatcher.dispatch(runtime.context, channelId, threadId, frame);
      this.applyPendingA2aStatuses(runtime);
      let terminalUpdate = false;
      for (const backendMessage of runtime.context.messages) {
        if (MemoryWaitNoticeStatus.isTransientMessage(backendMessage)) {
          runtime.pendingPayloads.delete(backendMessage.id);
          runtime.pendingMessages.delete(backendMessage.id);
          continue;
        }
        const projected = runtime.projector.project(backendMessage as ChatMessage, {
          graphRunning: runtime.context.graphRunning.value,
        });
        if (!projected.handled || !projected.message) continue;
        const serialized = JSON.stringify(projected.message);
        if (!serialized) continue;
        if (runtime.persistedPayloads.get(backendMessage.id) === serialized) {
          runtime.pendingPayloads.delete(backendMessage.id);
          runtime.pendingMessages.delete(backendMessage.id);
          continue;
        }
        if (runtime.pendingPayloads.get(backendMessage.id) === serialized) continue;
        runtime.pendingPayloads.set(backendMessage.id, serialized);
        runtime.pendingMessages.set(backendMessage.id, projected.message);
        terminalUpdate ||= this.isTerminalMessage(projected.message);
      }
      this.trimRuntime(runtime);
      if (!runtime.pendingMessages.size) return;
      if (terminalUpdate) await this.flush(runtime, channelId, threadId);
      else this.scheduleFlush(runtime, channelId, threadId, 200);
    } catch (error) {
      this.logger.warn('[ChatWindowHistoryRecorder] outbound history append failed', { channelId, threadId, error });
    }
  }

  async recordHeartbeat(beat: ChatHeartbeatBeat): Promise<void> {
    if (!beat?.threadId || !beat.id) return;
    const message = {
      id: beat.id,
      kind: 'heartbeat',
      createdAt: beat.createdAt,
      intervalMinutes: beat.intervalMinutes,
      text: beat.message,
    } as Message;
    try {
      const headerId = await this.store.appendMessages(beat.threadId, [message]);
      if (!headerId) this.logger.debug('[ChatWindowHistoryRecorder] no linked chat header; skipped heartbeat beat', { threadId: beat.threadId });
    } catch (error) {
      this.logger.warn('[ChatWindowHistoryRecorder] heartbeat history append failed', { threadId: beat.threadId, error });
    }
  }

  private runtime(channelId: string, threadId: string): ThreadRuntime {
    const key = `${ channelId }\u0000${ threadId }`;
    const existing = this.runtimes.get(key);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }

    this.evictIdleRuntimes(Date.now());

    const context = {
      messages: [],
      graphRunning: { value: false },
      waitingForUser: { value: false },
      stopReason: { value: null },
      currentActivity: { value: '' },
      registry: { setLoading: () => undefined },
      toolRunIdToMessageId: new Map(),
      speakListeners: [],
      setThreadId: () => undefined,
      getThreadId: () => threadId,
      handleTokenInfo: () => undefined,
      removeAsset: () => undefined,
    } as unknown as DispatchContext;
    const runtime: ThreadRuntime = {
      dispatcher: this.createDispatcher(),
      projector: this.createProjector(),
      context,
      persistedPayloads: new Map(),
      pendingPayloads: new Map(),
      pendingMessages: new Map(),
      pendingA2aStatuses: new Map(),
      noHeaderLogged: false,
      lastUsedAt: Date.now(),
    };
    this.runtimes.set(key, runtime);
    this.evictIdleRuntimes(runtime.lastUsedAt);
    return runtime;
  }

  private isTerminalMessage(message: Message): boolean {
    if (message.kind === 'streaming') return false;
    if (message.kind === 'tool') return message.status !== 'running';
    if (message.kind === 'subagent') return message.status !== 'running';
    if (message.kind === 'thinking') return message.completed;
    return true;
  }

  private applyPendingA2aStatuses(runtime: ThreadRuntime): void {
    for (const message of runtime.context.messages) {
      if (message.kind !== 'a2a_delivery_status' || !message.a2aDeliveryStatus) continue;
      runtime.pendingA2aStatuses.set(message.a2aDeliveryStatus.messageId, message.a2aDeliveryStatus);
    }
    while (runtime.pendingA2aStatuses.size > 500) {
      runtime.pendingA2aStatuses.delete(runtime.pendingA2aStatuses.keys().next().value!);
    }
    if (!runtime.pendingA2aStatuses.size) return;
    const markup = new A2aCardMarkup();
    for (const message of runtime.context.messages) {
      if (message.role !== 'assistant' || !message.content.includes('⟦SULLA_A2A:')) continue;
      let content = message.content;
      for (const status of runtime.pendingA2aStatuses.values()) content = markup.updateStatus(content, status);
      if (content !== message.content) message.content = content;
    }
  }

  private scheduleFlush(runtime: ThreadRuntime, channelId: string, threadId: string, delayMs: number): void {
    if (runtime.flushTimer || runtime.flushPromise) return;
    runtime.flushTimer = setTimeout(() => {
      runtime.flushTimer = undefined;
      void this.flush(runtime, channelId, threadId);
    }, delayMs);
  }

  private flush(runtime: ThreadRuntime, channelId: string, threadId: string): Promise<void> {
    if (runtime.flushTimer) {
      clearTimeout(runtime.flushTimer);
      runtime.flushTimer = undefined;
    }
    if (runtime.flushPromise) return runtime.flushPromise;
    let retryDelay = 0;
    runtime.flushPromise = this.drain(runtime, channelId, threadId)
      .catch(error => {
        this.logger.warn('[ChatWindowHistoryRecorder] outbound history append failed', { channelId, threadId, error });
        retryDelay = 1_000;
      })
      .finally(() => {
        runtime.flushPromise = undefined;
        runtime.lastUsedAt = Date.now();
        if (runtime.pendingMessages.size) this.scheduleFlush(runtime, channelId, threadId, retryDelay);
        this.evictIdleRuntimes(runtime.lastUsedAt);
      });
    return runtime.flushPromise;
  }

  private async drain(runtime: ThreadRuntime, channelId: string, threadId: string): Promise<void> {
    while (runtime.pendingMessages.size) {
      const updates = [...runtime.pendingMessages].map(([id, message]) => ({ id, message, serialized: runtime.pendingPayloads.get(id) }));
      runtime.pendingMessages.clear();
      runtime.pendingPayloads.clear();
      let headerId: string | null;
      try {
        headerId = await this.store.appendMessages(threadId, updates.map(update => update.message));
      } catch (error) {
        for (const update of updates) {
          if (runtime.pendingMessages.has(update.id)) continue;
          runtime.pendingMessages.set(update.id, update.message);
          if (update.serialized) runtime.pendingPayloads.set(update.id, update.serialized);
        }
        throw error;
      }
      if (!headerId) {
        if (!runtime.noHeaderLogged) {
          this.logger.debug('[ChatWindowHistoryRecorder] no linked chat header; skipped outbound frame', { channelId, threadId });
          runtime.noHeaderLogged = true;
        }
        continue;
      }
      runtime.noHeaderLogged = false;
      for (const update of updates) {
        if (update.serialized) runtime.persistedPayloads.set(update.id, update.serialized);
      }
    }
  }

  private trimRuntime(runtime: ThreadRuntime): void {
    const messages = runtime.context.messages;
    const bounded = new MessageWindow().trim(messages);
    if (bounded.length === messages.length) return;
    const retained = new Set(bounded.map(message => message.id));
    for (const message of messages) {
      if (retained.has(message.id)) continue;
      runtime.persistedPayloads.delete(message.id);
      runtime.pendingPayloads.delete(message.id);
      runtime.pendingMessages.delete(message.id);
    }
    messages.splice(0, messages.length, ...bounded);
  }

  private evictIdleRuntimes(now: number): void {
    const idle = [...this.runtimes.entries()].filter(([, runtime]) =>
      runtime.pendingMessages.size === 0 && runtime.pendingPayloads.size === 0
      && !runtime.flushTimer && !runtime.flushPromise && !runtime.context.graphRunning.value,
    );
    for (const [key, runtime] of idle) {
      if (now - runtime.lastUsedAt <= ChatWindowHistoryRecorder.IDLE_RUNTIME_TTL_MS) continue;
      this.runtimes.delete(key);
    }

    const remaining = [...this.runtimes.entries()]
      .filter(([, runtime]) => runtime.pendingMessages.size === 0 && runtime.pendingPayloads.size === 0
        && !runtime.flushTimer && !runtime.flushPromise && !runtime.context.graphRunning.value)
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt);
    for (const [key] of remaining) {
      if (this.runtimes.size <= ChatWindowHistoryRecorder.MAX_RUNTIMES) break;
      this.runtimes.delete(key);
    }
  }

  private readFrame(value: unknown): WebSocketMessage | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const frame = value as Partial<WebSocketMessage>;
    if (typeof frame.type !== 'string' || !frame.type) return null;
    return {
      type: frame.type,
      data: frame.data ?? null,
      id: typeof frame.id === 'string' ? frame.id : '',
      timestamp: typeof frame.timestamp === 'number' ? frame.timestamp : Date.now(),
      ...(typeof frame.channel === 'string' ? { channel: frame.channel } : {}),
    };
  }

  private threadId(frame: WebSocketMessage): string {
    const data = frame.data && typeof frame.data === 'object' && !Array.isArray(frame.data)
      ? frame.data as Record<string, unknown>
      : null;
    const explicit = typeof data?.thread_id === 'string' ? data.thread_id
      : typeof data?.threadId === 'string' ? data.threadId : '';
    if (explicit) return explicit;
    return frame.type === 'chat_message' && data?.kind === 'channel_message' && typeof data.toThreadId === 'string'
      ? data.toThreadId
      : '';
  }
}
