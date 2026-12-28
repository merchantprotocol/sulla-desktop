// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobTask } from '../../tools/agents/jobRegistry';

export interface TabRuntimeOwnershipPorts {
  hasLiveGraph(threadId: string): boolean;
  isExecutionOwned(threadId: string): Promise<boolean> | boolean;
  hasOpenTabView(threadId: string): boolean;
  hasTabSnapshots(): boolean;
  hasOpenTabSnapshot(threadId: string): boolean;
  openChildren(threadId: string): Promise<number>;
}

/**
 * Tri-state runtime-ownership probe for delegated tab tasks.
 *
 * Ordinary chat/tab conversation containers are closed after 30 minutes of idle time
 * (`BackendGraphWebSocketService.armConversationIdle`, `CONVERSATION_CONTAINER_IDLE_MS`)
 * and idle graph entries are evicted after 15 minutes (`ThreadGraphCache.evictIdle`).
 * Neither means an open idle tab is dead: the next turn restores state from
 * `ThreadStateStore` and launches a fresh container.
 *
 * Returns:
 * - `true`: an open tab, live graph, active execution/runner, or open child work still
 *   owns the thread and can run/wake it.
 * - `false`: confirmed no live runtime owns this thread anymore (renderer has reported its
 *   open tabs, this thread is absent from both the tab registry and live tab views, and no
 *   graph, execution owner, or live child holds it).
 * - `undefined`: ownership cannot be proven yet (e.g., renderer has not pushed an open-tab
 *   snapshot yet or child query failed) — callers fail closed.
 */
export class TabRuntimeOwnershipProbe {
  constructor(private readonly ports: TabRuntimeOwnershipPorts) {}

  async hasLiveRuntime(task: Pick<AgentJobTask, 'threadId'>): Promise<boolean | undefined> {
    const threadId = task.threadId?.trim();
    if (!threadId) return false;
    if (this.ports.hasLiveGraph(threadId)) return true;
    if (await this.ports.isExecutionOwned(threadId)) return true;
    if (this.ports.hasOpenTabView(threadId)) return true;

    const hasSnapshots = this.ports.hasTabSnapshots();
    if (hasSnapshots && this.ports.hasOpenTabSnapshot(threadId)) return true;

    try {
      if (await this.ports.openChildren(threadId) > 0) return true;
    } catch {
      return undefined;
    }

    // Fail closed until at least one Desktop window has reported its open chat tabs.
    if (!hasSnapshots) return undefined;
    return false;
  }
}
