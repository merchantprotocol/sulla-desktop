// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { ChatPaneItem, ChatPaneShowEvent } from '@pkg/shared/chatPane';

export type InlineBrowserPanePlacementAction =
  | { kind: 'show'; event: ChatPaneShowEvent }
  | { kind: 'close' };

/** Turns one session's placement updates into idempotent pane transitions for one chat. */
export class InlineBrowserPanePlacementCoordinator {
  private readonly placements = new Map<string, string>();
  private sequence = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  reset(): void {
    this.placements.clear();
  }

  observe(
    session: InlineBrowserSessionSnapshot,
    currentItem: ChatPaneItem | null,
    paneUserClosed: boolean,
    threadId: string,
  ): InlineBrowserPanePlacementAction | null {
    const previous = this.placements.get(session.sessionId);
    const showingThis = currentItem?.kind === 'inline-browser' && currentItem.sessionId === session.sessionId;
    let action: InlineBrowserPanePlacementAction | null = null;

    if (session.placement === 'pane' && session.status !== 'closed' && previous !== 'pane' &&
      !(previous === undefined && paneUserClosed)) {
      action = {
        kind: 'show',
        event: {
          requestId: `inline-browser-pane:${ session.sessionId }:${ ++this.sequence }`,
          threadId,
          item: { kind: 'inline-browser', sessionId: session.sessionId, title: session.title },
          origin: 'user',
          shownAt: this.now().toISOString(),
        },
      };
    } else if ((session.placement !== 'pane' || session.status === 'closed') && previous === 'pane' && showingThis) {
      action = { kind: 'close' };
    }

    this.placements.set(session.sessionId, session.status === 'closed' ? 'closed' : session.placement);
    return action;
  }
}
