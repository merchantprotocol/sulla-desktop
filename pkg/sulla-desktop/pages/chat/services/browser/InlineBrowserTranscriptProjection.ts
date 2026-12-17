// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { shallowRef } from 'vue';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { TranscriptEntry } from '../../components/transcript/toolGroups';
import type { DetailedTimelineItem } from '../../components/transcript/DetailedTimelineProjection';

export interface InlineBrowserTranscriptEntry {
  kind: 'browser';
  id: string;
  createdAt: number;
  session: InlineBrowserSessionSnapshot;
  expanded: boolean;
}

export type RenderedTranscriptEntry = TranscriptEntry | InlineBrowserTranscriptEntry;

/** Starts with only the newest active browser open; older cards can be expanded on demand. */
export class InlineBrowserCardExpansionState {
  readonly expandedSessionIds = shallowRef<ReadonlySet<string>>(new Set());

  private newestActiveSessionId: string | null = null;
  private sessionIds = new Set<string>();

  sync(sessions: readonly InlineBrowserSessionSnapshot[], rootThreadId?: string): void {
    const visibleSessions = rootThreadId
      ? sessions.filter(session => session.rootThreadId === rootThreadId && session.executionThreadId === rootThreadId)
      : sessions;
    this.sessionIds = new Set(visibleSessions.map(session => session.sessionId));
    const newestActive = [...visibleSessions]
      .filter(session => session.status !== 'closed')
      .sort((left, right) => right.createdAt - left.createdAt || right.sessionId.localeCompare(left.sessionId))[0]?.sessionId ?? null;

    if (newestActive !== this.newestActiveSessionId) {
      this.newestActiveSessionId = newestActive;
      this.expandedSessionIds.value = new Set(newestActive ? [newestActive] : []);
      return;
    }

    const retained = new Set([...this.expandedSessionIds.value].filter(sessionId => this.sessionIds.has(sessionId)));
    if (retained.size !== this.expandedSessionIds.value.size) this.expandedSessionIds.value = retained;
  }

  isExpanded(sessionId: string): boolean {
    return this.expandedSessionIds.value.has(sessionId);
  }

  toggle(sessionId: string): void {
    if (!this.sessionIds.has(sessionId)) return;
    const expanded = new Set(this.expandedSessionIds.value);
    if (expanded.has(sessionId)) expanded.delete(sessionId);
    else expanded.add(sessionId);
    this.expandedSessionIds.value = expanded;
  }
}

/** Inserts only the root chat's own sessions at their createdAt position without re-sorting canonical entries. */
export class InlineBrowserTranscriptProjection {
  private isValidTimestamp(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
  }

  project(
    entries: readonly TranscriptEntry[],
    sessions: readonly InlineBrowserSessionSnapshot[],
    rootThreadId: string,
    expansion: InlineBrowserCardExpansionState,
  ): RenderedTranscriptEntry[] {
    const browserEntries: InlineBrowserTranscriptEntry[] = sessions
      .filter(session => session.rootThreadId === rootThreadId && session.executionThreadId === rootThreadId)
      .map(session => ({
        kind: 'browser',
        id: `inline-browser:${session.sessionId}`,
        createdAt: session.createdAt,
        session,
        expanded: expansion.isExpanded(session.sessionId),
      }));

    if (browserEntries.length === 0) return [...entries];

    const projected: RenderedTranscriptEntry[] = [...entries];
    const sortedBrowserEntries = [...browserEntries].sort((left, right) => {
      const leftAt = this.isValidTimestamp(left.createdAt) ? left.createdAt : Number.MAX_SAFE_INTEGER;
      const rightAt = this.isValidTimestamp(right.createdAt) ? right.createdAt : Number.MAX_SAFE_INTEGER;
      return leftAt - rightAt || left.id.localeCompare(right.id);
    });
    for (const browserEntry of sortedBrowserEntries) {
      if (!this.isValidTimestamp(browserEntry.createdAt)) {
        projected.push(browserEntry);
        continue;
      }
      const nextIndex = projected.findIndex(entry =>
        this.isValidTimestamp(entry.createdAt) && entry.createdAt > browserEntry.createdAt,
      );
      if (nextIndex < 0) projected.push(browserEntry);
      else projected.splice(nextIndex, 0, browserEntry);
    }
    return projected;
  }

  /** Adds the main chat agent's browser activity to the detailed chronological stream. */
  projectDetailed(
    items: readonly DetailedTimelineItem[],
    sessions: readonly InlineBrowserSessionSnapshot[],
    rootThreadId: string,
    expansion: InlineBrowserCardExpansionState,
  ): DetailedTimelineItem[] {
    const browserItems: DetailedTimelineItem[] = sessions
      .filter(session => session.rootThreadId === rootThreadId && session.executionThreadId === rootThreadId)
      .map(session => ({
        kind: 'browser',
        id: `inline-browser:${session.sessionId}`,
        at: session.createdAt,
        session,
        expanded: expansion.isExpanded(session.sessionId),
      }));

    if (browserItems.length === 0) return [...items];

    const projected = [...items];
    for (const browserItem of browserItems.sort((left, right) => {
      const leftAt = this.isValidTimestamp(left.at) ? left.at : Number.MAX_SAFE_INTEGER;
      const rightAt = this.isValidTimestamp(right.at) ? right.at : Number.MAX_SAFE_INTEGER;
      return leftAt - rightAt || left.id.localeCompare(right.id);
    })) {
      if (!this.isValidTimestamp(browserItem.at)) {
        projected.push(browserItem);
        continue;
      }
      const nextItemIndex = projected.findIndex(item => this.isValidTimestamp(item.at) && item.at > browserItem.at);
      if (nextItemIndex < 0) projected.push(browserItem);
      else projected.splice(nextItemIndex, 0, browserItem);
    }
    return projected;
  }
}
