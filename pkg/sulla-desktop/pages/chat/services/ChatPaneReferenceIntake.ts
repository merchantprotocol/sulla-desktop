// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneReferenceFactory } from '@pkg/shared/chatPaneReference';

import { asMessageId } from '../types/chat';

import type { PaneReferenceMessage } from '../models/Message';

/** The slice of the chat transcript a chip needs. */
export interface ChatPaneReferenceTranscript {
  /** Backend thread id of the chat this transcript shows. */
  backendThreadId(): string | undefined;
  has(messageId: string): boolean;
  /** Append and save with the thread (so the chip survives a restart). */
  appendAndPersist(message: PaneReferenceMessage): void;
}

/**
 * Accepts a "Showing in pane" chip pushed by main for this chat. Payloads are
 * re-validated, must belong to this chat's backend thread, and are applied
 * once per (thread, tool call), so a resend never adds a second chip.
 */
export class ChatPaneReferenceIntake {
  constructor(
    private readonly transcript: ChatPaneReferenceTranscript,
    private readonly references = new ChatPaneReferenceFactory(),
  ) {}

  accept(payload: unknown): PaneReferenceMessage | null {
    const record = this.references.parse(payload);
    if (!record) return null;
    const threadId = this.transcript.backendThreadId();
    if (!threadId || record.threadId !== threadId) return null;
    if (this.transcript.has(record.id)) return null;
    const message: PaneReferenceMessage = { ...record, id: asMessageId(record.id) };
    this.transcript.appendAndPersist(message);
    return message;
  }
}
