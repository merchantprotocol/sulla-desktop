// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
  | 'artifact-other-chat';

export interface ChatPaneRejection { status: 'rejected'; reason: ChatPaneRejectReason; message: string }

/**
 * Outcome of one show request. `shown` means the event reached the renderer of
 * the chat that owns the pane; `recorded_not_visible` means that chat is not
 * open in any Desktop window, so nothing was opened, focused or created.
 */
export type ChatPaneShowResult =
  | { status: 'shown'; requestId: string; threadId: string; tabIds: string[]; deduplicated: boolean }
  | { status: 'recorded_not_visible'; requestId: string; threadId: string; deduplicated: boolean }
  | ChatPaneRejection;

/**
 * Which chats may receive the item:
 * - 'ancestry': the caller's own chat or, for a hidden delegated agent, the
 *   nearest chat above it in its persisted job ancestry that is open.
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
