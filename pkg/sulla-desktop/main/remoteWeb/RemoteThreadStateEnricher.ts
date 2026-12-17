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
  }): Promise<{ state: RemoteThreadActivityState; label: string; detail?: string }>;
}

/**
 * Enriches open chat tab summaries with live thread activity state,
 * preserving running/waiting/heartbeat activity even while pending decisions exist.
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
      const pendingDecisionCount = pendingDecisions.filter(d =>
        ids.includes(d.conversationId) || (d.displayConversationId ? ids.includes(d.displayConversationId) : false),
      ).length;

      const locallyRunning = Boolean(
        tab.running ||
        (tab.backendThreadId && runningSet.has(tab.backendThreadId)) ||
        (tab.chatThreadId && runningSet.has(tab.chatThreadId)),
      );

      let liveState: RemoteThreadActivityState = tab.activityState && tab.activityState !== 'idle'
        ? tab.activityState
        : (locallyRunning ? 'working' : 'idle');
      let liveLabel = liveState !== 'idle'
        ? (tab.activityLabel || this.defaultLabel(liveState))
        : 'Inactive';
      let statusDetail = tab.statusDetail;

      if (this.provider && (liveState === 'idle' || !statusDetail)) {
        try {
          const inspected = await this.provider.inspectThread({
            tabId:           tab.tabId,
            backendThreadId: tab.backendThreadId,
            chatThreadId:    tab.chatThreadId,
          });
          if (inspected.detail && !statusDetail) statusDetail = inspected.detail;
          if (liveState === 'idle' && inspected.state !== 'idle') {
            liveState = inspected.state;
            liveLabel = inspected.label;
          } else if (liveState === 'needs_you' && inspected.state !== 'idle' && inspected.state !== 'needs_you') {
            liveState = inspected.state;
            liveLabel = inspected.label;
          }
        } catch { /* fall through to idle/tab state */ }
      }

      const working = locallyRunning || liveState === 'working';
      if (working) {
        return {
          ...tab,
          running:              true,
          activityState:        'working' as const,
          activityLabel:        pendingDecisionCount > 0 ? `${ liveLabel } · ${ pendingDecisionCount } pending` : liveLabel,
          pendingDecisionCount,
          ...(statusDetail ? { statusDetail } : {}),
        };
      }

      if (pendingDecisionCount > 0) {
        const qSuffix = `${ pendingDecisionCount } pending`;
        const activityLabel = (liveState === 'waiting' || liveState === 'stalled' || liveState === 'quiet')
          ? `${ liveLabel } · ${ qSuffix }`
          : (pendingDecisionCount === 1 ? 'Needs your input' : `${ pendingDecisionCount } questions · Needs you`);
        return {
          ...tab,
          running:              false,
          activityState:        'needs_you' as const,
          activityLabel,
          pendingDecisionCount,
          ...(statusDetail ? { statusDetail } : {}),
        };
      }

      return {
        ...tab,
        running:              false,
        activityState:        liveState,
        activityLabel:        liveLabel,
        pendingDecisionCount: 0,
        ...(statusDetail ? { statusDetail } : {}),
      };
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
