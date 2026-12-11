// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// chatMessagesIpc.ts — Electron IPC bridge for durable chat transcripts.
// Thread state is persisted to the unified conversations store:
// conversation_history (header + non-message thread state) and
// conversation_messages (one row per message, original UI message in payload).
// Renderer reads are page-bounded; explicit full-state reads stay opt-in.

import type { IpcController, IpcRegistrar } from './ipc/IpcController';
import type { ChatMessagePage, ChatThreadDelta, ChatThreadStatePage } from '../agent/database/models/ConversationThreadStore';

export interface ChatThreadStatePort {
  saveThreadDelta(id: string, delta: ChatThreadDelta): Promise<unknown>;
  /** Legacy full-snapshot writer remains available for non-renderer callers. */
  saveThreadState?(id: string, state: unknown): Promise<unknown>;
  loadThreadState(id: string): Promise<unknown>;
  loadThreadStatePage(id: string, limit: number): Promise<ChatThreadStatePage>;
  loadMessagesBefore(id: string, beforeMessageId: string, limit: number): Promise<any[]>;
  loadMessagesBeforePage?(id: string, cursor: string | undefined, beforeMessageId: string | undefined, limit: number): Promise<ChatMessagePage>;
  deleteThreadState(id: string): Promise<unknown>;
  deleteMessages(threadId: string, messageIds: string[]): Promise<unknown>;
  getMessageCount(id: string): Promise<number>;
}

export interface ChatMessagesLogger {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface ChatToolPayloadReader { load(threadId: string, toolRunId: string): Promise<unknown | null> }

/**
 * Validates a renderer chat-messages:save delta at the IPC boundary, before
 * the store sees it: a real thread id, a state whose thread id matches, an
 * array of message objects and string removal ids.
 */
export class ChatThreadDeltaValidator {
  static readonly MAX_ID_LENGTH = 200;

  /** Returns null when the delta is acceptable, otherwise a short reason. */
  problem(id: unknown, delta: unknown): string | null {
    if (typeof id !== 'string' || id.length === 0 || id.length > ChatThreadDeltaValidator.MAX_ID_LENGTH) return 'thread id must be a non-empty string';
    if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return 'delta must be an object';
    const candidate = delta as { state?: unknown; messages?: unknown; removedMessageIds?: unknown; approxBytes?: unknown };
    const state = candidate.state as { thread?: { id?: unknown } } | null | undefined;
    if (!state || typeof state !== 'object' || !state.thread || typeof state.thread !== 'object') return 'delta.state.thread is required';
    if (state.thread.id !== id) return 'delta.state.thread.id must match the thread id';
    if (!Array.isArray(candidate.messages)) return 'delta.messages must be an array';
    if (!candidate.messages.every(message => !!message && typeof message === 'object' && !Array.isArray(message))) return 'delta.messages must contain message objects';
    if (candidate.removedMessageIds !== undefined
      && (!Array.isArray(candidate.removedMessageIds) || !candidate.removedMessageIds.every(value => typeof value === 'string'))) {
      return 'delta.removedMessageIds must be a string array';
    }
    if (candidate.approxBytes !== undefined && (typeof candidate.approxBytes !== 'number' || !Number.isFinite(candidate.approxBytes))) {
      return 'delta.approxBytes must be a finite number';
    }
    return null;
  }
}

/** chat-messages:* — save/load/delete thread state and count messages. */
export class ChatMessagesIpcController implements IpcController {
  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly store: ChatThreadStatePort,
    private readonly log: ChatMessagesLogger,
    private readonly payloads?: ChatToolPayloadReader,
    private readonly deltas: ChatThreadDeltaValidator = new ChatThreadDeltaValidator(),
  ) {}

  register(): void {
    const { store, log } = this;

    this.ipc.handle('chat-messages:save', async(_event, id: string, delta: ChatThreadDelta) => {
      const problem = this.deltas.problem(id, delta);
      if (problem) {
        log.error(`[ChatMessagesIpc] Rejected malformed save delta: ${ problem }`);

        return { success: false, error: `Invalid chat delta: ${ problem }` };
      }
      try {
        await store.saveThreadDelta(id, delta);
        const approxBytes = typeof delta?.approxBytes === 'number'
          ? delta.approxBytes
          : Math.round(JSON.stringify(delta).length * 2);
        log.log(`[ChatMessagesIpc] save threadId=${ id } messages=${ Array.isArray(delta?.messages) ? delta.messages.length : 0 } bytes≈${ approxBytes }`);

        return { success: true };
      } catch (err) {
        log.error('[ChatMessagesIpc] Failed to save thread state:', err);

        return { success: false, error: String(err) };
      }
    });

    this.ipc.handle('chat-messages:load', async(_event, id: string, options?: { full?: boolean }) => {
      try {
        if (options?.full) {
          const state = await store.loadThreadState(id);
          return { success: true, data: state, page: { hasMore: false, cursor: null } };
        }
        const startedAt = Date.now();
        const page = await store.loadThreadStatePage(id, 100);
        const messagesLoaded = page.state?.thread?.messages?.length ?? 0;
        log.log(`[ChatMessagesIpc] load threadId=${ id } messages=${ messagesLoaded } bytes≈${ page.approxBytes } ms=${ Date.now() - startedAt }`);
        return {
          success: true,
          data: page.state,
          page: { hasMore: page.hasMore, cursor: page.cursor },
          approxBytes: page.approxBytes,
        };
      } catch (err) {
        log.error('[ChatMessagesIpc] Failed to load thread state:', err);

        return { success: false, error: String(err) };
      }
    });

    this.ipc.handle('chat-messages:tool-payload', async(_event, input: { threadId: string; toolRunId: string }) => {
      try {
        const data = await this.payloads?.load(input.threadId, input.toolRunId);
        return data == null ? { success: false, error: 'Tool payload is not available in the conversation log.' } : { success: true, data };
      } catch (err) { log.error('[ChatMessagesIpc] Failed to load tool payload:', err); return { success: false, error: String(err) }; }
    });

    this.ipc.handle('chat-messages:load-before', async(_event, input: { threadId: string; cursor?: string; beforeMessageId?: string; limit?: number }) => {
      try {
        const page = store.loadMessagesBeforePage
          ? await store.loadMessagesBeforePage(input.threadId, input.cursor, input.beforeMessageId, input.limit ?? 50)
          : {
            data: await store.loadMessagesBefore(input.threadId, input.beforeMessageId ?? '', input.limit ?? 50),
            hasMore: false,
            cursor: null,
          };
        return { success: true, ...page };
      } catch (err) {
        log.error('[ChatMessagesIpc] Failed to load older messages:', err);
        return { success: false, error: String(err), data: [] };
      }
    });

    this.ipc.handle('chat-messages:delete', async(_event, id: string) => {
      try {
        await store.deleteThreadState(id);

        return { success: true };
      } catch (err) {
        log.error('[ChatMessagesIpc] Failed to delete thread state:', err);

        return { success: false, error: String(err) };
      }
    });

    this.ipc.handle('chat-messages:delete-messages', async(_event, input: { threadId: string; messageIds: string[] }) => {
      try { await store.deleteMessages(input.threadId, input.messageIds); return { success: true }; }
      catch (err) { log.error('[ChatMessagesIpc] Failed to delete messages:', err); return { success: false, error: String(err) }; }
    });

    this.ipc.handle('chat-messages:message-count', async(_event, id: string) => {
      try {
        const count = await store.getMessageCount(id);

        return { success: true, count };
      } catch (err) {
        log.error('[ChatMessagesIpc] Failed to get message count:', err);

        return { success: false, error: String(err), count: 0 };
      }
    });

    log.log('[ChatMessagesIpc] IPC bridge initialized');
  }
}
