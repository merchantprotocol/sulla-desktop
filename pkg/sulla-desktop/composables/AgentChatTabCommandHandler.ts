// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Renderer side of agent chat tabs: the `open-agent-chat-tab` and
 * `close-agent-chat-tab` agent-commands from main.
 *
 * Open: an agent-opened tab is added to the tab bar in the BACKGROUND. The
 * active tab only changes when main sends `focus: true`, which it does only
 * for a granted foreground lease or a human "Open in tab" click.
 *
 * Close (job returned/stopped, or idle for 30 minutes): only agent-opened tabs
 * close; a tab the human opened stays. Closing never changes the active tab
 * unless the closed tab was active, and then the human goes back to the tab
 * they were on before it, not a random neighbour. The thread and its history
 * are kept; only the tab goes away.
 */

import type { ActiveTabHistory } from './ActiveTabHistory';
import type { BrowserTab } from './useBrowserTabs';
import type { AgentTabIdleReaper } from '@pkg/shared/AgentTabIdleReaper';

export interface AgentChatTabCommandPorts {
  tabs():                    readonly BrowserTab[];
  createTab(url: string, opts: { mode: 'chat'; title: string; agentChat: NonNullable<BrowserTab['agentChat']> }): BrowserTab;
  closeTab(tabId: string):   Promise<boolean>;
  updateTab(tabId: string, patch: Pick<BrowserTab, 'agentChat'>): void;
  /** Id of the tab in front of the human, if any. */
  activeTabId():             string | undefined;
  /** Bring a tab to the front (router.push). */
  activate(tabId: string):   unknown;
  /** Switch the active tab without a history entry (router.replace); resolves once the route moved. */
  switchTo(tabId: string):   Promise<unknown>;
  /** Bind the tab's chat storage to the backend thread. */
  bindThread(tabId: string, threadId: string): void;
  /** Clear promoted-task routing after a tab with a job contract is removed. */
  tabClosed?(contractId: string, threadId: string): void | Promise<unknown>;
}

export class AgentChatTabCommandHandler {
  private readonly contractTabs = new Map<string, { contractId: string; threadId: string }>();

  constructor(
    private readonly ports: AgentChatTabCommandPorts,
    private readonly history: ActiveTabHistory,
    private readonly reaper: AgentTabIdleReaper,
  ) {}

  /** Track job chat tabs restored from a previous session or moved in from another window. */
  adoptOpenTabs(): void {
    for (const tab of this.ports.tabs()) {
      if (tab.mode !== 'chat' || !tab.agentChat) continue;
      this.rememberContractTab(tab.id, tab.agentChat.contractId, tab.agentChat.threadId);
      if (tab.agentChat.openedByAgent === true && !this.reaper.isTracked(tab.id)) this.reaper.track(tab.id, 'chat', true);
    }
  }

  /** The active tab changed: record it and restart idle time for both tabs. */
  onActiveTabChanged(nextId: string | undefined, previousId: string | undefined): void {
    this.reaper.touch(previousId);
    this.reaper.touch(nextId);
    this.history.visit(nextId);
  }

  /** The open tab set changed: forget closed tabs, adopt restored agent tabs. */
  onTabsChanged(openTabIds: readonly string[]): void {
    const open = new Set(openTabIds);
    for (const [tabId, contract] of this.contractTabs) {
      if (open.has(tabId)) continue;
      this.contractTabs.delete(tabId);
      try {
        void Promise.resolve(this.ports.tabClosed?.(contract.contractId, contract.threadId)).catch(error => {
          console.warn('[AgentChatTabCommandHandler] promoted-tab close notification failed:', error);
        });
      } catch (error) {
        console.warn('[AgentChatTabCommandHandler] promoted-tab close notification failed:', error);
      }
    }
    this.reaper.retain(openTabIds);
    this.adoptOpenTabs();
  }

  /** A transferred tab leaves this window without actually closing. */
  forgetTransferred(tabId: string): void {
    this.contractTabs.delete(tabId);
  }

  open(args: Record<string, unknown>): BrowserTab | undefined {
    const threadId = AgentChatTabCommandHandler.text(args.threadId);
    const agentId = AgentChatTabCommandHandler.text(args.agentId);
    const contractId = AgentChatTabCommandHandler.text(args.contractId);
    if (!threadId || !agentId || !contractId) return undefined;

    const openedByAgent = args.openedBy !== 'human';
    const existing = this.findByContract(contractId);
    const tab = existing ?? this.ports.createTab('about:blank', {
      mode:      'chat',
      title:     AgentChatTabCommandHandler.text(args.title) || String(args.agentName || agentId),
      agentChat: {
        threadId,
        agentId,
        agentName:       String(args.agentName || agentId),
        parentThreadId:  String(args.parentThreadId || ''),
        parentAgentId:   String(args.parentAgentId || ''),
        parentAgentName: String(args.parentAgentName || args.parentAgentId || 'parent agent'),
        contractId,
        depth:           Number(args.depth || 1),
        openedByAgent,
      },
    });

    // A human reopening an agent tab claims it: it no longer auto-closes.
    if (existing?.agentChat && !openedByAgent) this.ports.updateTab(existing.id, { agentChat: { ...existing.agentChat, openedByAgent: false } });
    // Computed from inputs, not read back from `tab`: updateTab may replace the tab object rather than mutate it.
    const agentOwned = existing ? (openedByAgent && existing.agentChat?.openedByAgent === true) : openedByAgent;
    if (!existing || !agentOwned) this.reaper.track(tab.id, 'chat', agentOwned);
    if (tab.agentChat) this.rememberContractTab(tab.id, tab.agentChat.contractId, tab.agentChat.threadId);

    this.ports.bindThread(tab.id, threadId);
    if (args.focus === true) this.ports.activate(tab.id);
    return tab;
  }

  /** Close the agent-opened tab of a returned/stopped job. Returns true when a tab closed. */
  async close(args: Record<string, unknown>): Promise<boolean> {
    const contractId = AgentChatTabCommandHandler.text(args.contractId);
    const threadId = AgentChatTabCommandHandler.text(args.threadId);
    const tab = (contractId ? this.findByContract(contractId) : undefined)
      ?? (threadId ? this.ports.tabs().find(candidate => candidate.mode === 'chat' && candidate.agentChat?.threadId === threadId) : undefined);
    if (!tab || tab.agentChat?.openedByAgent !== true) return false;
    return this.closeTabKeepingFocus(tab.id);
  }

  /** Idle-reaper close action. */
  closeIdle(tabId: string): Promise<boolean> {
    const tab = this.ports.tabs().find(candidate => candidate.id === tabId);
    if (!tab || this.ports.activeTabId() === tabId) return Promise.resolve(false);
    return this.closeTabKeepingFocus(tabId);
  }

  private async closeTabKeepingFocus(tabId: string): Promise<boolean> {
    if (this.ports.activeTabId() === tabId) {
      const openIds = this.ports.tabs().map(tab => tab.id);
      const previous = this.history.previous(tabId, openIds);
      // Without a previous tab, AgentRouter's active-tab guard picks a neighbour.
      if (previous) await this.ports.switchTo(previous);
    }
    this.reaper.untrack(tabId);
    this.history.forget(tabId);
    return this.ports.closeTab(tabId);
  }

  private findByContract(contractId: string): BrowserTab | undefined {
    return this.ports.tabs().find(tab => tab.mode === 'chat' && tab.agentChat?.contractId === contractId);
  }

  private rememberContractTab(tabId: string, contractId: string, threadId: string): void {
    if (contractId && threadId) this.contractTabs.set(tabId, { contractId, threadId });
  }

  private static text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
  }
}
