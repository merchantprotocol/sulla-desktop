// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

interface NativeContentTab {
  id: string;
  mode: string;
}

/** Chooses the native tooltip surface only when the active route has native content above the shell. */
export class AgentRouterNativeContentPolicy {
  constructor(private readonly processPerTab: boolean) {}

  shouldUseDedicatedView(mode: string): boolean {
    return mode !== 'browser' && (this.processPerTab || ['chat', 'conversations', 'secretary', 'decide'].includes(mode));
  }

  isActive(routePath: string, tabs: readonly NativeContentTab[], openedTabIds: ReadonlySet<string>): boolean {
    const tabId = /^\/Browser\/(.+)$/.exec(routePath)?.[1];
    if (!tabId || !openedTabIds.has(tabId)) return false;

    const tab = tabs.find(candidate => candidate.id === tabId);
    if (!tab) return false;

    // Browser tabs host a WebContentsView in either mode. Other modes only move
    // into a native WebContentsView when per-tab process isolation is enabled.
    return tab.mode === 'browser' || this.processPerTab;
  }
}
