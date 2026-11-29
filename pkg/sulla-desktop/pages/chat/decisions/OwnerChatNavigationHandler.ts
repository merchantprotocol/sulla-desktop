// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import type { HistoryChatEntry } from '@pkg/pages/chat/services/historyRestore';
import type {
  OwnerChatNavigationAcknowledgement,
  OwnerChatNavigationInput,
  OwnerChatNavigationRequest,
  OwnerChatNavigationResult,
} from '@pkg/shared/ownerChatNavigation';
import {
  OWNER_CHAT_ACK_CHANNEL,
  OWNER_CHAT_REQUEST_CHANNEL,
} from '@pkg/shared/ownerChatNavigation';

export interface OwnerChatNavigationIpc {
  on(channel: string, listener: (event: unknown, request: unknown) => void): unknown;
  removeListener(channel: string, listener: (event: unknown, request: unknown) => void): unknown;
  send(channel: string, acknowledgement: OwnerChatNavigationAcknowledgement): void;
}

/** Receives owner-shell requests, restores the history tab, and activates it exactly once per conversation. */
export class OwnerChatNavigationHandler {
  private readonly inFlight = new Map<string, Promise<OwnerChatNavigationResult>>();
  private listening = false;

  constructor(
    private readonly ipc: OwnerChatNavigationIpc,
    private readonly restoreChat: (entry: HistoryChatEntry) => BrowserTab,
    private readonly activateTab: (tabId: string) => Promise<boolean>,
  ) {}

  start(): void {
    if (this.listening) return;
    this.listening = true;
    this.ipc.on(OWNER_CHAT_REQUEST_CHANNEL, this.onRequest);
  }

  stop(): void {
    if (!this.listening) return;
    this.listening = false;
    this.ipc.removeListener(OWNER_CHAT_REQUEST_CHANNEL, this.onRequest);
  }

  async open(input: OwnerChatNavigationInput): Promise<OwnerChatNavigationResult> {
    if (!this.isInput(input)) return { ok: false, reason: 'failed' };
    const existing = this.inFlight.get(input.conversationId);
    if (existing) return existing;

    const operation = this.restoreAndActivate(input).catch((): OwnerChatNavigationResult => ({ ok: false, reason: 'failed' }))
      .finally(() => this.inFlight.delete(input.conversationId));
    this.inFlight.set(input.conversationId, operation);
    return operation;
  }

  private readonly onRequest = (_event: unknown, payload: unknown): void => {
    const request = this.parseRequest(payload);
    if (!request) {
      const requestId = payload && typeof payload === 'object' ? (payload as { requestId?: unknown }).requestId : undefined;
      if (typeof requestId === 'string' && requestId.length <= 128) {
        this.ipc.send(OWNER_CHAT_ACK_CHANNEL, { requestId, result: { ok: false, reason: 'failed' } });
      }
      return;
    }
    void this.open(request).then(result => this.ipc.send(OWNER_CHAT_ACK_CHANNEL, { requestId: request.requestId, result }))
      .catch(() => this.ipc.send(OWNER_CHAT_ACK_CHANNEL, { requestId: request.requestId, result: { ok: false, reason: 'failed' } }));
  };

  private async restoreAndActivate(input: OwnerChatNavigationInput): Promise<OwnerChatNavigationResult> {
    const tab = this.restoreChat({ id: input.conversationId, thread_id: input.conversationId, type: 'graph', title: input.title });
    return await this.activateTab(tab.id) ? { ok: true } : { ok: false, reason: 'failed' };
  }

  private parseRequest(payload: unknown): OwnerChatNavigationRequest | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const request = payload as Record<string, unknown>;
    if (Object.keys(request).some(key => !['requestId', 'conversationId', 'title'].includes(key))) return null;
    if (typeof request.requestId !== 'string' || !request.requestId.trim() || request.requestId.length > 128) return null;
    if (typeof request.conversationId !== 'string' || typeof request.title !== 'string') return null;
    return { requestId: request.requestId, conversationId: request.conversationId, title: request.title };
  }

  private isInput(input: OwnerChatNavigationInput): boolean {
    return !!input && typeof input === 'object'
      && typeof input.conversationId === 'string' && !!input.conversationId.trim() && input.conversationId.length <= 2_048
      && typeof input.title === 'string' && input.title.length <= 512;
  }
}
