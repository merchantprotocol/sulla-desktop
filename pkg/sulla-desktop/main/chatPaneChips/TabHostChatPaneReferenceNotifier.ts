// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CHAT_PANE_REFERENCE_CHANNEL, type ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

import type { ChatPaneReferenceNotifier } from '@pkg/agent/services/ChatPaneReferenceRecorder';
import type { ChatTabHostSource } from '@pkg/main/chatPane/VisibleChatLocator';

/**
 * Sends a chip to exactly the chat tabs the pane router delivered the item to.
 * Send only: nothing is focused, shown or activated.
 */
export class TabHostChatPaneReferenceNotifier implements ChatPaneReferenceNotifier {
  constructor(private readonly hosts: ChatTabHostSource) {}

  notify(record: ChatPaneReferenceRecord, tabIds: readonly string[]): void {
    const wanted = new Set(tabIds);
    for (const host of this.hosts.chatTabHosts()) {
      if (!wanted.has(host.tabId)) continue;
      try {
        if (!host.contents.isDestroyed()) host.contents.send(CHAT_PANE_REFERENCE_CHANNEL, record);
      } catch { /* A renderer that went away mid-send just doesn't get the chip. */ }
    }
  }
}
