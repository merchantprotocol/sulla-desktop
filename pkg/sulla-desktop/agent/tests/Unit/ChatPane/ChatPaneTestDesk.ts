// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { vi } from 'vitest';

import type { ChatTabHost } from '@pkg/main/chatPane/ChatPaneContracts';
import { ChatPaneRouter } from '@pkg/main/chatPane/ChatPaneRouter';
import type { ChatPaneRouterOptions } from '@pkg/main/chatPane/ChatPaneRouter';
import { RootChatResolver } from '@pkg/main/chatPane/RootChatResolver';
import { VisibleChatLocator } from '@pkg/main/chatPane/VisibleChatLocator';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

/** One fake tab renderer. The focus spy sits on the object the router really receives. */
export class FakeTab {
  readonly sent: { channel: string; payload: ChatPaneShowEvent }[] = [];
  readonly contents = {
    send:        vi.fn((channel: string, payload: ChatPaneShowEvent) => { this.sent.push({ channel, payload }) }),
    isDestroyed: vi.fn(() => this.destroyed),
    focus:       vi.fn(),
  };

  destroyed = false;
  constructor(readonly tabId: string, readonly descriptor: Record<string, unknown>) {}
}

/**
 * A small in-memory Desktop: tabs and their windows, the persisted job
 * ancestry and the conversation-history rows that link tabs to threads.
 * The router under test is the real one wired exactly as production.
 */
export class ChatPaneTestDesk {
  readonly tabs: FakeTab[] = [];
  readonly parents = new Map<string, string>();
  readonly historyThreadByTab = new Map<string, string>();
  readonly logs: string[] = [];
  /** Threads whose job lookup throws (store unavailable). */
  readonly brokenLookups = new Set<string>();
  historyFails = false;
  readonly tabSource = {
    chatTabHosts: vi.fn((): ChatTabHost[] => this.tabs.map(tab => ({ tabId: tab.tabId, contents: tab.contents, descriptor: tab.descriptor }))),
  };

  clock = Date.parse('2026-11-29T18:00:00.000Z');
  private nextRequest = 0;

  readonly router = this.buildRouter();

  /** The real router wired to this desk exactly as production wires it. */
  buildRouter(options: ChatPaneRouterOptions = {}): ChatPaneRouter {
    return new ChatPaneRouter(
      new RootChatResolver({
        taskForThread: async threadId => {
          if (this.brokenLookups.has(threadId)) throw new Error('job store unavailable');
          return this.parents.has(threadId) ? { parentThreadId: this.parents.get(threadId) } : null;
        },
      }),
      new VisibleChatLocator(this.tabSource, {
        getByIds: async ids => {
          if (this.historyFails) throw new Error('history unavailable');
          return new Map(ids.filter(id => this.historyThreadByTab.has(id)).map(id => [id, { thread_id: this.historyThreadByTab.get(id) }]));
        },
      }),
      { now: () => this.clock, createRequestId: () => `request-${ ++this.nextRequest }`, logger: { log: message => this.logs.push(message) }, ...options },
    );
  }

  /** A normal chat tab whose thread is known from its history row. */
  openChat(tabId: string, threadId: string): FakeTab {
    const tab = new FakeTab(tabId, { id: tabId, mode: 'chat' });
    this.historyThreadByTab.set(tabId, threadId);
    this.tabs.push(tab);
    return tab;
  }

  /** A visible agent-owned chat tab whose descriptor names its thread. */
  openAgentChat(tabId: string, threadId: string): FakeTab {
    const tab = new FakeTab(tabId, { id: tabId, mode: 'chat', agentChat: { threadId } });
    this.tabs.push(tab);
    return tab;
  }

  delegate(childThreadId: string, parentThreadId: string): void {
    this.parents.set(childThreadId, parentThreadId);
  }

  allEvents(): ChatPaneShowEvent[] {
    return this.tabs.flatMap(tab => tab.sent.map(entry => entry.payload));
  }

  /** Window/tab-manager focus is proven against production wiring in ChatPaneRouterFactory.spec.ts. */
  expectNothingActivated(expect: (value: unknown) => any): void {
    for (const tab of this.tabs) expect(tab.contents.focus).not.toHaveBeenCalled();
  }
}
