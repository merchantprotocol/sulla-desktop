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

/** `lookup-failed` means some tab's thread could not be read, so "not open" can't be proven. */
export type ChatLocation =
  | { status: 'visible'; chat: VisibleChat }
  | { status: 'not-visible' }
  | { status: 'lookup-failed' };

/**
 * Finds the tab renderers that are already showing one exact chat thread. It
 * only reads state: no tab is created, activated or brought to the front.
 */
export class VisibleChatLocator {
  constructor(private readonly hosts: ChatTabHostSource, private readonly history: ChatTabThreadHistory) {}

  /** Every open tab rendering `threadId`, and nothing else. */
  async locate(threadId: string): Promise<ChatLocation> {
    const wanted = typeof threadId === 'string' ? threadId.trim() : '';
    if (!wanted) return { status: 'not-visible' };
    const live = this.hosts.chatTabHosts().filter(host => !host.contents.isDestroyed());
    if (live.length === 0) return { status: 'not-visible' };

    const threadByTab = new Map<string, string>();
    const unknown: string[] = [];
    for (const host of live) {
      const agentThread = this.agentChatThread(host.descriptor);
      if (agentThread) threadByTab.set(host.tabId, agentThread);
      else unknown.push(host.tabId);
    }
    if (unknown.length > 0) {
      let rows: Map<string, { thread_id?: string | null }>;
      try {
        rows = await this.history.getByIds(unknown);
      } catch {
        return { status: 'lookup-failed' };
      }
      for (const tabId of unknown) {
        const rowThread = rows.get(tabId)?.thread_id;
        if (typeof rowThread === 'string' && rowThread.trim()) threadByTab.set(tabId, rowThread.trim());
      }
    }

    const hosts = live.filter(host => threadByTab.get(host.tabId) === wanted);
    return hosts.length > 0 ? { status: 'visible', chat: { threadId: wanted, hosts } } : { status: 'not-visible' };
  }

  private agentChatThread(descriptor: unknown): string {
    if (!descriptor || typeof descriptor !== 'object') return '';
    const agentChat = (descriptor as { agentChat?: { threadId?: unknown } }).agentChat;
    return typeof agentChat?.threadId === 'string' ? agentChat.threadId.trim() : '';
  }
}
