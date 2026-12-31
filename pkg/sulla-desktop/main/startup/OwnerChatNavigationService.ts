// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { ConversationHistoryRecord } from '@pkg/agent/database/models/ConversationHistoryModel';
import type {
  OwnerChatNavigationAcknowledgement,
  OwnerChatNavigationInput,
  OwnerChatNavigationRequest,
  OwnerChatNavigationResult,
} from '@pkg/shared/ownerChatNavigation';
import {
  OWNER_CHAT_ACK_CHANNEL,
  OWNER_CHAT_OPEN_CHANNEL,
  OWNER_CHAT_REQUEST_CHANNEL,
} from '@pkg/shared/ownerChatNavigation';

interface OwnerLookup {
  resolveOwner(sender: Electron.WebContents): Electron.BrowserWindow | null;
  isAgentFilesSurface?(sender: Electron.WebContents): boolean;
}

interface ConversationHistoryRepository {
  getById(id: string): Promise<ConversationHistoryRecord | null>;
  listByThread(threadId: string): Promise<ConversationHistoryRecord[]>;
}

interface IpcRegistrar {
  handle(channel: string, listener: (event: Electron.IpcMainInvokeEvent, payload: unknown) => Promise<OwnerChatNavigationResult>): void;
  on?(channel: string, listener: (event: Electron.IpcMainEvent, payload: unknown) => void): void;
}

interface PendingNavigation {
  owner: Electron.BrowserWindow;
  resolve(result: OwnerChatNavigationResult): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Routes a trusted isolated-tab request through its owner shell and awaits the shell's result. */
export class OwnerChatNavigationService {
  private readonly pending = new Map<string, PendingNavigation>();

  constructor(
    private readonly tabs: OwnerLookup,
    private readonly history: ConversationHistoryRepository,
    private readonly ipc: IpcRegistrar,
    private readonly timeoutMs = 5_000,
    private readonly createRequestId: () => string = randomUUID,
  ) {}

  register(): void {
    if (!this.ipc.on) throw new Error('Owner chat navigation requires IPC event registration');
    this.ipc.handle(OWNER_CHAT_OPEN_CHANNEL, (event, payload) => this.open(event, payload));
    this.ipc.on(OWNER_CHAT_ACK_CHANNEL, (event, payload) => this.acknowledge(event, payload));
  }

  private async open(event: Electron.IpcMainInvokeEvent, payload: unknown): Promise<OwnerChatNavigationResult> {
    if (this.tabs.isAgentFilesSurface?.(event.sender)) throw new Error('Hidden Files surfaces cannot forward navigation into the owner window');
    const owner = this.tabs.resolveOwner(event.sender);
    if (!owner || owner.isDestroyed() || event.sender.isDestroyed()) throw new Error('Untrusted internal tab caller');

    const input = this.parseInput(payload);
    if (!input) return { ok: false, reason: 'failed' };

    let history: ConversationHistoryRecord | null;
    try {
      history = await this.findConversation(input.conversationId);
    } catch {
      return { ok: false, reason: 'failed' };
    }
    if (!history) return { ok: false, reason: 'missing' };
    if (history.archived || history.status === 'archived') return { ok: false, reason: 'archived' };
    if (history.deleted_at || history.status === 'deleted' || history.hidden || !['chat', 'graph'].includes(history.type)) {
      return { ok: false, reason: 'missing' };
    }

    const requestId = this.createRequestId();
    const request: OwnerChatNavigationRequest = {
      ...input,
      requestId,
      title: history.title?.trim() || input.title,
    };

    return await new Promise(resolve => {
      const timer = setTimeout(() => this.finish(requestId, { ok: false, reason: 'failed' }), this.timeoutMs);
      (timer as any).unref?.();
      this.pending.set(requestId, { owner, resolve, timer });
      try {
        owner.webContents.send(OWNER_CHAT_REQUEST_CHANNEL, request);
      } catch {
        this.finish(requestId, { ok: false, reason: 'failed' });
      }
    });
  }

  private async findConversation(conversationId: string): Promise<ConversationHistoryRecord | null> {
    const [byId, byThread] = await Promise.all([
      this.history.getById(conversationId),
      this.history.listByThread(conversationId),
    ]);
    const records = [...new Map([byId, ...byThread].filter((record): record is ConversationHistoryRecord => !!record).map(record => [record.id, record])).values()]
      .filter(record => !record.hidden && ['chat', 'graph'].includes(record.type) && !record.deleted_at && record.status !== 'deleted');
    return records.find(record => !record.archived && record.status !== 'archived') ?? records[0] ?? null;
  }

  private parseInput(payload: unknown): OwnerChatNavigationInput | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const input = payload as Record<string, unknown>;
    if (Object.keys(input).some(key => !['conversationId', 'title'].includes(key))) return null;
    if (typeof input.conversationId !== 'string' || !input.conversationId.trim() || input.conversationId.length > 2_048) return null;
    if (typeof input.title !== 'string' || input.title.length > 512) return null;
    return { conversationId: input.conversationId.trim(), title: input.title.trim() || 'Conversation' };
  }

  private acknowledge(event: Electron.IpcMainEvent, payload: unknown): void {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    const acknowledgement = payload as OwnerChatNavigationAcknowledgement;
    if (typeof acknowledgement.requestId !== 'string') return;
    const pending = this.pending.get(acknowledgement.requestId);
    if (!pending || pending.owner.isDestroyed() || event.sender !== pending.owner.webContents) return;
    const result = this.parseResult(acknowledgement.result);
    this.finish(acknowledgement.requestId, result ?? { ok: false, reason: 'failed' });
  }

  private parseResult(value: unknown): OwnerChatNavigationResult | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = value as Record<string, unknown>;
    if (result.ok === true && Object.keys(result).length === 1) return { ok: true };
    if (result.ok === false && ['missing', 'archived', 'failed'].includes(String(result.reason)) && Object.keys(result).length === 2) {
      return { ok: false, reason: result.reason as 'missing' | 'archived' | 'failed' };
    }
    return null;
  }

  private finish(requestId: string, result: OwnerChatNavigationResult): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.resolve(result);
  }
}
