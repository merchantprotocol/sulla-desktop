// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isChatTabActivitySnapshot, type ChatTabActivitySnapshot } from '@pkg/shared/ChatTabActivity';

export interface InternalTabActivitySender {
  send(channel: 'internal-tab-view:chat-running', tabId: string, running: boolean, activity: ChatTabActivitySnapshot): void;
}

/** Forwards only the owning tab host's renderer-safe activity summary. */
export class ChatActivityForwarder {
  constructor(private readonly sender: InternalTabActivitySender) {}

  forward(tabId: string, running: boolean, input: unknown): void {
    if (!input || typeof input !== 'object') return;
    const detail = input as ChatTabActivitySnapshot & { tabId?: unknown };
    if (detail.tabId !== tabId || !isChatTabActivitySnapshot(detail)) return;

    this.sender.send('internal-tab-view:chat-running', tabId, running, {
      state: detail.state,
      ...(detail.detail ? { detail: detail.detail } : {}),
      ...(detail.browserActivity ? { browserActivity: detail.browserActivity } : {}),
    });
  }
}
