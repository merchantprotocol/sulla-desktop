// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  RemoteChatTabSummary,
  RemotePendingDecision,
  RemoteThreadActivityState,
} from '@pkg/shared/remoteAccess';

export interface RemoteThreadActivityProvider {
  inspectThread(ids: {
    tabId:           string;
    backendThreadId: string;
    chatThreadId:    string;
  }): Promise<{ state: RemoteThreadActivityState; label: string }>;
}

/**
 * Enriches open chat tab summaries with live thread activity state
 * (needs_you > working > waiting/quiet/stalled > idle).
 */
export class RemoteThreadStateEnricher {
  constructor(
    private readonly listPendingDecisions: () => Promise<RemotePendingDecision[]>,
    private readonly getRunningThreads: () => ReadonlySet<string>,
    private readonly provider?: RemoteThreadActivityProvider,
  ) {}

  async enrich(tabs: RemoteChatTabSummary[]): Promise<RemoteChatTabSummary[]> {
    const pendingDecisions = await this.listPendingDecisions().catch(() => []);
    const runningSet = this.getRunningThreads();

    return Promise.all(tabs.map(async(tab) => {
      const ids = [tab.backendThreadId, tab.chatThreadId, tab.tabId].filter(Boolean);
      const hasDecision = pendingDecisions.some(d =>
        ids.includes(d.conversationId) || (d.displayConversationId ? ids.includes(d.displayConversationId) : false),
      );
      if (hasDecision) {
        return { ...tab, activityState: 'needs_you' as const, activityLabel: 'Needs your input' };
      }

      const locallyRunning = Boolean(
        tab.running ||
        (tab.backendThreadId && runningSet.has(tab.backendThreadId)) ||
        (tab.chatThreadId && runningSet.has(tab.chatThreadId)),
      );
      if (tab.activityState && tab.activityState !== 'idle') {
        return {
          ...tab,
          running:       locallyRunning || tab.activityState === 'working',
          activityState: tab.activityState,
          activityLabel: tab.activityLabel || this.defaultLabel(tab.activityState),
        };
      }
      if (locallyRunning) {
        return { ...tab, running: true, activityState: 'working' as const, activityLabel: 'Working' };
      }

      if (this.provider) {
        try {
          const inspected = await this.provider.inspectThread({
            tabId:           tab.tabId,
            backendThreadId: tab.backendThreadId,
            chatThreadId:    tab.chatThreadId,
          });
          return {
            ...tab,
            running:       inspected.state === 'working',
            activityState: inspected.state,
            activityLabel: inspected.label,
          };
        } catch { /* fall through to idle */ }
      }

      return { ...tab, activityState: 'idle' as const, activityLabel: 'Inactive' };
    }));
  }

  private defaultLabel(state: RemoteThreadActivityState): string {
    switch (state) {
    case 'needs_you': return 'Needs your input';
    case 'stalled':   return 'Stalled';
    case 'working':   return 'Working';
    case 'waiting':   return 'Waiting';
    case 'quiet':     return 'Quiet';
    default:          return 'Inactive';
    }
  }
}
