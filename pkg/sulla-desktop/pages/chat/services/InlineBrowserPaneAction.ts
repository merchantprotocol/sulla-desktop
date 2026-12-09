// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InjectionKey } from 'vue';

import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';
import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { InlineBrowserSessionStore } from './browser/InlineBrowserSessionStore';

/** Shared entry point for opening a live worker session in its parent chat pane. */
export class InlineBrowserPaneAction {
  private sequence = 0;

  constructor(
    private readonly sessions: InlineBrowserSessionStore,
    private readonly rootThreadId: () => string,
    private readonly showInPane: (event: ChatPaneShowEvent) => void = () => undefined,
    private readonly now: () => Date = () => new Date(),
  ) {}

  sessionForWorker(jobId: string | undefined, taskIndex: number | undefined): InlineBrowserSessionSnapshot | null {
    if (!jobId?.trim() || !Number.isSafeInteger(taskIndex) || (taskIndex ?? -1) < 0) return null;
    const rootThreadId = this.rootThreadId();
    if (!rootThreadId) return null;
    return this.sessions.forThread(rootThreadId).find(session => session.status !== 'closed'
      && session.rootThreadId === rootThreadId
      && session.executionThreadId !== session.rootThreadId
      && session.jobId === jobId
      && session.taskIndex === taskIndex) ?? null;
  }

  async openWorker(jobId: string | undefined, taskIndex: number | undefined): Promise<boolean> {
    const session = this.sessionForWorker(jobId, taskIndex);
    if (!session) return false;
    return this.openSession(session.sessionId);
  }

  async openSession(sessionId: string): Promise<boolean> {
    const rootThreadId = this.rootThreadId();
    const session = this.sessions.forThread(rootThreadId).find(item => item.sessionId === sessionId &&
      item.rootThreadId === rootThreadId && item.status !== 'closed');
    if (!session) return false;
    await this.sessions.setPlacement(session.sessionId, 'pane');
    this.showInPane({
      requestId: `inline-browser-open:${ session.sessionId }:${ ++this.sequence }`,
      threadId: session.rootThreadId,
      item: { kind: 'inline-browser', sessionId: session.sessionId, title: session.title },
      origin: 'user',
      shownAt: this.now().toISOString(),
    });
    return true;
  }
}

export const INLINE_BROWSER_PANE_ACTION_KEY: InjectionKey<InlineBrowserPaneAction> = Symbol('inline-browser-pane-action');
