// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrowserWindow, WebContents } from 'electron';

export interface InlineBrowserChatHostSource {
  chatTabHosts(): { tabId: string; contents: WebContents; descriptor: unknown }[];
}

export interface InlineBrowserChatHistorySource {
  getByIds(ids: string[]): Promise<Map<string, { thread_id?: string | null }>>;
}

/** Resolves the existing owner window for a root chat without activating or focusing a tab. */
export class InlineBrowserOwnerWindowResolver {
  private readonly hostByThread = new Map<string, string>();

  constructor(
    private readonly hosts: InlineBrowserChatHostSource,
    private readonly history: InlineBrowserChatHistorySource,
    private readonly ownerForContents: (contents: WebContents) => BrowserWindow | null,
    private readonly mainAgentWindow: () => BrowserWindow | null,
  ) {}

  async resolve(rootThreadId: string): Promise<BrowserWindow | null> {
    const threadId = rootThreadId.trim();
    if (!threadId) return this.fallback();

    const liveHosts = this.hosts.chatTabHosts().filter(host => !host.contents.isDestroyed());
    const directHost = liveHosts.find(host => this.agentChatThread(host.descriptor) === threadId);
    if (directHost) {
      this.hostByThread.set(threadId, directHost.tabId);
      return this.ownerForContents(directHost.contents) ?? this.fallback();
    }

    const historyHosts = liveHosts.filter(host => !this.agentChatThread(host.descriptor));
    if (!historyHosts.length) return this.fallback();
    let rows: Map<string, { thread_id?: string | null }>;
    try {
      rows = await this.history.getByIds(historyHosts.map(host => host.tabId));
    } catch {
      return this.fallback();
    }

    const chatHost = historyHosts.find(host => rows.get(host.tabId)?.thread_id?.trim() === threadId);
    if (!chatHost) return this.fallback();
    this.hostByThread.set(threadId, chatHost.tabId);
    return this.ownerForContents(chatHost.contents) ?? this.fallback();
  }

  /** Synchronous live lookup used to re-home sessions when their host tab moves windows. */
  currentWindow(rootThreadId: string): BrowserWindow | null {
    const threadId = rootThreadId.trim();
    if (!threadId) return this.fallback();
    const liveHosts = this.hosts.chatTabHosts().filter(host => !host.contents.isDestroyed());
    const host = liveHosts.find(candidate => this.agentChatThread(candidate.descriptor) === threadId)
      ?? liveHosts.find(candidate => candidate.tabId === this.hostByThread.get(threadId));
    if (host) {
      this.hostByThread.set(threadId, host.tabId);
      return this.ownerForContents(host.contents) ?? this.fallback();
    }
    return null;
  }

  private agentChatThread(descriptor: unknown): string {
    if (!descriptor || typeof descriptor !== 'object') return '';
    const threadId = (descriptor as { agentChat?: { threadId?: unknown } }).agentChat?.threadId;
    return typeof threadId === 'string' ? threadId.trim() : '';
  }

  private fallback(): BrowserWindow | null {
    const main = this.mainAgentWindow();
    return main && !main.isDestroyed() ? main : null;
  }
}
