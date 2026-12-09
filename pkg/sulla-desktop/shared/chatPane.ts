// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shared contract between the main-process pane router and the chat pane UI.
 * One item at a time is shown in a chat's pane; transcript chips are the history.
 */
export type ChatPaneItem =
  | { kind: 'file'; fileId: string; path: string; name: string }
  | { kind: 'url'; url: string; title?: string }
  | { kind: 'artifact'; artifactId: string; title?: string }
  | { kind: 'inline-browser'; sessionId: string; title?: string };

export interface ChatPaneShowEvent {
  /** Stable id for this show request; repeats with the same id are ignored. */
  requestId: string;
  /** Backend thread id of the visible root chat that owns the pane. */
  threadId: string;
  item: ChatPaneItem;
  /** 'agent' requests never reopen a pane the user closed; 'user' (chip click) does. */
  origin: 'agent' | 'user';
  toolCallId?: string;
  /** ISO timestamp. */
  shownAt: string;
}

export const CHAT_PANE_SHOW_CHANNEL = 'chat-pane:show';
