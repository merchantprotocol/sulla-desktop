// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';

export interface InlineBrowserNeedsYouItem {
  kind: 'inline-browser';
  id: string;
  rootThreadId: string;
  executionThreadId: string;
  sessionId: string;
  jobId?: string;
  taskIndex?: number;
  title: string;
  detail: string;
  createdAt: number;
}

/** Projects durable browser challenge tasks into a one-row-per-session jump-only inbox list. */
export class InlineBrowserNeedsYouInbox {
  constructor(private readonly actionability: DecisionActionability = new DecisionActionability()) {}

  forThread(
    rootThreadId: string,
    sessions: readonly InlineBrowserSessionSnapshot[],
    decisions: readonly DecisionRecord[],
    now = Date.now(),
  ): InlineBrowserNeedsYouItem[] {
    if (!rootThreadId) return [];
    const needingHuman = new Map(sessions
      .filter(session => session.rootThreadId === rootThreadId && ['needs_you', 'human_control'].includes(session.status))
      .map(session => [session.sessionId, session]));
    const latestDecisionBySession = new Map<string, DecisionRecord>();

    for (const decision of decisions) {
      const sessionId = decision.payload?.inlineBrowserSessionId;
      if (decision.kind !== 'question' || decision.conversationId !== rootThreadId || typeof sessionId !== 'string' ||
          !needingHuman.has(sessionId) || !this.actionability.isHumanActionable(decision, now)) continue;
      const current = latestDecisionBySession.get(sessionId);
      if (!current || decision.createdAt > current.createdAt) latestDecisionBySession.set(sessionId, decision);
    }

    return [...latestDecisionBySession].flatMap(([sessionId, decision]) => {
      const session = needingHuman.get(sessionId);
      if (!session) return [];
      return [{
        kind: 'inline-browser' as const,
        id: `inline-browser:${ sessionId }`,
        rootThreadId: session.rootThreadId,
        executionThreadId: session.executionThreadId,
        sessionId,
        ...(session.jobId ? { jobId: session.jobId } : {}),
        ...(session.taskIndex !== undefined ? { taskIndex: session.taskIndex } : {}),
        title: decision.title || 'Browser needs you',
        detail: session.needsYouReason || decision.questions?.[0]?.question || 'The browser is waiting for your help.',
        createdAt: decision.createdAt,
      }];
    }).sort((left, right) => right.createdAt - left.createdAt || left.sessionId.localeCompare(right.sessionId));
  }
}
