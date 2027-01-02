// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneItem } from '@pkg/shared/chatPane';

export type ChatPaneRejectReason =
  | 'no-thread'
  | 'thread-mismatch'
  | 'invalid-request'
  | 'invalid-url'
  | 'invalid-item'
  | 'artifact-not-found'
  | 'artifact-other-chat'
  /** The caller's chat or its root could not be proven (ancestry cycle, lookup error, too deep). */
  | 'target-unresolved';

export interface ChatPaneRejection { status: 'rejected'; reason: ChatPaneRejectReason; message: string }

/** Why a non-visible show left no "Showing in pane" chip in the saved chat. */
export type ChatPaneNotRecordedReason = 'no-conversation' | 'persist-failed';

/**
 * Outcome of one show request. `shown` means the event reached the renderer of
 * the chat that owns the pane; `recorded_not_visible` means that chat is not
 * open in any Desktop window, so nothing was opened, focused or created, and
 * the item was recorded in its saved transcript. `not_recorded` is the same
 * non-visible show when that record could not be written (no saved chat yet,
 * or the database write failed): nothing opened and nothing was kept.
 */
export type ChatPaneShowResult =
  | { status: 'shown'; requestId: string; threadId: string; tabIds: string[]; deduplicated: boolean }
  | { status: 'recorded_not_visible'; requestId: string; threadId: string; deduplicated: boolean }
  | { status: 'not_recorded'; requestId: string; threadId: string; deduplicated: boolean; reason: ChatPaneNotRecordedReason; message: string }
  | ChatPaneRejection;

/**
 * Which chats may receive the item:
 * - 'ancestry': the caller's own chat if it is open in a tab; otherwise only
 *   the ROOT chat at the top of the caller's complete persisted job ancestry,
 *   if that root is open. A visible intermediate lead chat never receives it.
 *   If the root can't be proven (cycle, lookup error, too deep) the request is
 *   rejected with 'target-unresolved' and nothing is sent.
 * - 'own-thread': only the caller's own chat (thread-scoped records such as
 *   chat artifacts can only be loaded by the chat that owns them).
 */
export type ChatPaneTargetScope = 'ancestry' | 'own-thread';

export type ChatPaneAuthorization = { ok: true; item?: ChatPaneItem } | ChatPaneRejection;

export interface ChatPaneShowRequest {
  /** Trusted invocation thread (graph state / verified tool session), never tool input. */
  callerThreadId: string;
  item:           ChatPaneItem;
  scope:          ChatPaneTargetScope;
  toolCallId?:    string;
  /** When true, clears userClosed so explicit user-facing opens reopen a closed pane. */
  reopenIfClosed?: boolean;
  /** Runs once the receiving chat is known; may reject or return a canonical item. */
  authorize?(targetThreadId: string): Promise<ChatPaneAuthorization>;
}

/** The one capability agent tools need: ask main to show an item in a chat pane. */
export interface ChatPaneShowPort {
  show(request: ChatPaneShowRequest): Promise<ChatPaneShowResult>;
}

/** Minimal renderer handle: the pane path may only send, never focus or activate. */
export interface ChatPaneContents {
  send(channel: string, payload: unknown): void;
  isDestroyed(): boolean;
}

export interface ChatTabHost { tabId: string; contents: ChatPaneContents; descriptor: unknown }
