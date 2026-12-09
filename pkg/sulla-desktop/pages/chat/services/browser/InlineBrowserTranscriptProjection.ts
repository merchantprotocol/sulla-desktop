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

/** Inserts only the root chat's own sessions at their createdAt position. */
export class InlineBrowserTranscriptProjection {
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

    return [
      ...entries.map((entry, index) => ({ entry, index, createdAt: entry.createdAt, priority: 0 })),
      ...browserEntries.map((entry, index) => ({ entry, index: entries.length + index, createdAt: entry.createdAt, priority: 1 })),
    ]
      .sort((left, right) => left.createdAt - right.createdAt || left.priority - right.priority || left.index - right.index)
      .map(item => item.entry);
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

    const projected = [...items];
    for (const browserItem of browserItems.sort((left, right) => left.at - right.at || left.id.localeCompare(right.id))) {
      const nextItemIndex = projected.findIndex(item => item.at > browserItem.at);
      if (nextItemIndex < 0) projected.push(browserItem);
      else projected.splice(nextItemIndex, 0, browserItem);
    }
    return projected;
  }
}
