// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatTabHost } from './ChatPaneContracts';

export interface ChatTabHostSource {
  /** Live chat tab renderers. Reading this must never activate, show or focus anything. */
  chatTabHosts(): ChatTabHost[];
}

export interface ChatTabThreadHistory {
  /** Conversation history rows are keyed by tab id and carry the tab's current chat thread. */
  getByIds(ids: string[]): Promise<Map<string, { thread_id?: string | null }>>;
}

export interface VisibleChat { threadId: string; hosts: ChatTabHost[] }

/**
 * Finds the tab renderers that are already showing a chat thread. It only
 * reads state: no tab is created, activated or brought to the front.
 */
export class VisibleChatLocator {
  constructor(private readonly hosts: ChatTabHostSource, private readonly history: ChatTabThreadHistory) {}

  /** The first thread in `threadIds` that some open tab renders, with every tab rendering it. */
  async locateFirst(threadIds: string[]): Promise<VisibleChat | null> {
    const wanted = threadIds.map(id => id.trim()).filter(Boolean);
    if (wanted.length === 0) return null;
    const live = this.hosts.chatTabHosts().filter(host => !host.contents.isDestroyed());
    if (live.length === 0) return null;

    const threadByTab = new Map<string, string>();
    const unknown: string[] = [];
    for (const host of live) {
      const agentThread = this.agentChatThread(host.descriptor);
      if (agentThread) threadByTab.set(host.tabId, agentThread);
      else unknown.push(host.tabId);
    }
    if (unknown.length > 0) {
      let rows = new Map<string, { thread_id?: string | null }>();
      try {
        rows = await this.history.getByIds(unknown);
      } catch {
        rows = new Map();
      }
      for (const tabId of unknown) {
        const threadId = rows.get(tabId)?.thread_id;
        if (typeof threadId === 'string' && threadId.trim()) threadByTab.set(tabId, threadId.trim());
      }
    }

    for (const threadId of wanted) {
      const hosts = live.filter(host => threadByTab.get(host.tabId) === threadId);
      if (hosts.length > 0) return { threadId, hosts };
    }
    return null;
  }

  private agentChatThread(descriptor: unknown): string {
    if (!descriptor || typeof descriptor !== 'object') return '';
    const agentChat = (descriptor as { agentChat?: { threadId?: unknown } }).agentChat;
    return typeof agentChat?.threadId === 'string' ? agentChat.threadId.trim() : '';
  }
}
