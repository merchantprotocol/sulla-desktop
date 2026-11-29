// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneReferenceFactory, type ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

import type { ChatPaneReferenceStore } from '../database/models/ChatPaneReferenceRepository';
import type {
  ChatPaneAuthorization,
  ChatPaneShowPort,
  ChatPaneShowRequest,
  ChatPaneShowResult,
} from '@pkg/main/chatPane/ChatPaneContracts';
import type { ChatPaneItem } from '@pkg/shared/chatPane';

/** Hands a chip to the chat renderers the router already delivered the item to. */
export interface ChatPaneReferenceNotifier {
  notify(record: ChatPaneReferenceRecord, tabIds: readonly string[]): void;
}

export interface ChatPaneReferenceLogger { log(message: string): void }

/**
 * Records one "Showing in pane" chip per successful show. The receiving chat
 * is the router's own trusted resolution (`result.threadId`), never tool input.
 * - `shown`: the open chat receives the chip live and saves it with its transcript.
 * - `recorded_not_visible`: no renderer has the chat, so the chip is written
 *   into its saved conversation and appears the next time it loads.
 * Rejections record nothing.
 */
export class ChatPaneReferenceRecorder {
  constructor(
    private readonly store: ChatPaneReferenceStore,
    private readonly notifier: ChatPaneReferenceNotifier,
    private readonly logger: ChatPaneReferenceLogger = { log: message => console.log(message) },
    private readonly references = new ChatPaneReferenceFactory(),
    private readonly now: () => number = Date.now,
  ) {}

  async record(item: ChatPaneItem, toolCallId: string, result: ChatPaneShowResult): Promise<ChatPaneReferenceRecord | null> {
    if (result.status === 'rejected') return null;
    const record = this.references.create({ threadId: result.threadId, toolCallId, item, status: result.status, createdAt: this.now() });
    if (result.status === 'shown') {
      this.notifier.notify(record, result.tabIds);
    } else {
      const stored = await this.store.appendToChat(record);
      this.logger.log(`[chat-pane] chip ${ stored } kind=${ item.kind } thread=${ record.threadId }`);
    }
    return record;
  }
}

/**
 * Decorates the pane router so every successful show leaves a chip. It only
 * observes: the router still resolves, authorizes, dedupes and delivers, and a
 * chip failure never changes the tool's result.
 */
export class RecordingChatPaneShowPort implements ChatPaneShowPort {
  constructor(
    private readonly inner: ChatPaneShowPort,
    private readonly recorder: ChatPaneReferenceRecorder,
    private readonly logger: ChatPaneReferenceLogger = { log: message => console.log(message) },
  ) {}

  async show(request: ChatPaneShowRequest): Promise<ChatPaneShowResult> {
    let item = request.item;
    const authorize = request.authorize;
    const observed: ChatPaneShowRequest = authorize
      ? {
        ...request,
        authorize: async(targetThreadId: string): Promise<ChatPaneAuthorization> => {
          const authorization = await authorize(targetThreadId);
          if (!('status' in authorization) && authorization.item) item = authorization.item;
          return authorization;
        },
      }
      : request;
    const result = await this.inner.show(observed);
    // A coalesced repeat (same item, same chat, moments apart) already has its chip.
    if (result.status === 'rejected' || result.deduplicated) return result;
    try {
      await this.recorder.record(item, request.toolCallId || result.requestId, result);
    } catch (error) {
      this.logger.log(`[chat-pane] chip not recorded kind=${ item.kind }: ${ error instanceof Error ? error.message : String(error) }`);
    }
    return result;
  }
}
