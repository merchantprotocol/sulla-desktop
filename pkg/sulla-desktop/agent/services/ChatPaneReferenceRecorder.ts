// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneReferenceFactory, type ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

import type { ChatPaneReferenceStore } from '../database/models/ChatPaneReferenceRepository';
import type {
  ChatPaneAuthorization,
  ChatPaneNotRecordedReason,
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

/** What happened to the chip of one show. */
export type ChatPaneReferenceOutcome =
  | { recorded: true; record: ChatPaneReferenceRecord }
  | { recorded: false; reason: ChatPaneNotRecordedReason; message: string };

const NOT_RECORDED_MESSAGES: Record<ChatPaneNotRecordedReason, string> = {
  'no-conversation': 'That chat is not open in a Sulla Desktop window and has no saved conversation yet, so nothing was opened and the item was not recorded in its transcript.',
  'persist-failed':  'That chat is not open in a Sulla Desktop window, so nothing was opened, and recording the item in its transcript failed. Nothing was kept.',
};

/**
 * Records one "Showing in pane" chip per successful show. The receiving chat
 * is the router's own trusted resolution (`result.threadId`), never tool input.
 * - `shown`: the open chat receives the chip live and saves it with its transcript.
 * - `recorded_not_visible`: no renderer has the chat, so the chip is written
 *   into its saved conversation and appears the next time it loads. When that
 *   chat has no saved row, or the write fails, the outcome says so: it is never
 *   reported as recorded, and no conversation row is ever created here.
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

  async record(item: ChatPaneItem, toolCallId: string, result: ChatPaneShowResult): Promise<ChatPaneReferenceOutcome | null> {
    if (result.status !== 'shown' && result.status !== 'recorded_not_visible') return null;
    const record = this.references.create({ threadId: result.threadId, toolCallId, item, status: result.status, createdAt: this.now() });
    if (result.status === 'shown') {
      this.notifier.notify(record, result.tabIds);
      return { recorded: true, record };
    }
    let stored: Awaited<ReturnType<ChatPaneReferenceStore['appendToChat']>>;
    try {
      stored = await this.store.appendToChat(record);
    } catch (error) {
      this.logger.log(`[chat-pane] chip not recorded kind=${ item.kind } thread=${ record.threadId } reason=persist-failed: ${ error instanceof Error ? error.message : String(error) }`);
      return this.notRecorded('persist-failed');
    }
    this.logger.log(`[chat-pane] chip ${ stored } kind=${ item.kind } thread=${ record.threadId }`);
    return stored === 'no-conversation' ? this.notRecorded('no-conversation') : { recorded: true, record };
  }

  private notRecorded(reason: ChatPaneNotRecordedReason): ChatPaneReferenceOutcome {
    return { recorded: false, reason, message: NOT_RECORDED_MESSAGES[reason] };
  }
}

/**
 * Decorates the pane router so every successful show leaves a chip. The router
 * still resolves, authorizes, dedupes and delivers; this only adds the chip and,
 * for a chat that is not open, reports honestly when the chip could not be kept
 * (`not_recorded`). A live show is never turned into a failure.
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
    if (result.status === 'rejected' || result.status === 'not_recorded' || result.deduplicated) return result;
    const toolCallId = request.toolCallId?.trim() || '';
    if (!toolCallId) {
      // Without the executor's tool call id a retried call cannot be recognised; the chip is keyed by this one request.
      this.logger.log(`[chat-pane] no stable tool call id kind=${ item.kind }; chip keyed by request ${ result.requestId }`);
    }
    let outcome: ChatPaneReferenceOutcome | null;
    try {
      outcome = await this.recorder.record(item, toolCallId || result.requestId, result);
    } catch (error) {
      this.logger.log(`[chat-pane] chip not recorded kind=${ item.kind }: ${ error instanceof Error ? error.message : String(error) }`);
      outcome = result.status === 'recorded_not_visible'
        ? { recorded: false, reason: 'persist-failed', message: NOT_RECORDED_MESSAGES['persist-failed'] }
        : null;
    }
    if (result.status === 'recorded_not_visible' && outcome && !outcome.recorded) {
      return { status: 'not_recorded', requestId: result.requestId, threadId: result.threadId, deduplicated: false, reason: outcome.reason, message: outcome.message };
    }
    return result;
  }
}
