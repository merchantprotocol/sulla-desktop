// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InlineBrowserSessionSnapshot, InlineBrowserStatus } from '@pkg/shared/inlineBrowser';

export type InlineBrowserCardState = 'loading' | 'working' | 'idle' | 'control' | 'needs' | 'error' | 'closed';
export type InlineBrowserControlAction = 'take_control' | 'hand_back' | null;

/** Pure presentation policy for the live card and its collapsed transcript row. */
export class InlineBrowserCardPresenter {
  private readonly timeFormatter = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

  state(status: InlineBrowserStatus): InlineBrowserCardState {
    const stateByStatus: Record<InlineBrowserStatus, InlineBrowserCardState> = {
      loading: 'loading',
      acting: 'working',
      idle: 'idle',
      human_control: 'control',
      needs_you: 'needs',
      error: 'error',
      closed: 'closed',
    };
    return stateByStatus[status];
  }

  controlAction(session: InlineBrowserSessionSnapshot): InlineBrowserControlAction {
    if (session.status === 'human_control') return 'hand_back';
    if (session.status === 'loading' || session.status === 'acting' || session.status === 'idle' ||
        session.status === 'needs_you' || session.status === 'error') return 'take_control';
    return null;
  }

  showsLivePage(session: InlineBrowserSessionSnapshot, expanded: boolean): boolean {
    return expanded && (session.placement === 'chat' || session.placement === 'tab') &&
      session.status !== 'closed' && session.status !== 'error';
  }

  showsSummaryRow(session: InlineBrowserSessionSnapshot, expanded: boolean): boolean {
    return !expanded || session.placement === 'pane' || session.status === 'closed';
  }

  site(session: InlineBrowserSessionSnapshot): string {
    try {
      return new URL(session.url).host || session.title || 'Browser';
    } catch {
      return session.title || session.url || 'Browser';
    }
  }

  agentInitial(session: InlineBrowserSessionSnapshot): string {
    return session.agentId.trim().charAt(0).toLocaleUpperCase() || 'S';
  }

  address(session: InlineBrowserSessionSnapshot): { host: string; path: string } {
    try {
      const url = new URL(session.url);
      return { host: url.host, path: `${url.pathname}${url.search}${url.hash}` };
    } catch {
      return { host: session.url, path: '' };
    }
  }

  activity(session: InlineBrowserSessionSnapshot): string {
    switch (session.status) {
      case 'human_control': return "You're in control";
      case 'needs_you': return 'Needs you';
      case 'error': return "Page didn't load";
      case 'closed': return 'Closed';
      case 'loading': return session.lastAction || `Opening ${this.site(session)}`;
      case 'acting':
      case 'idle': return session.lastAction || (session.status === 'idle' ? 'Ready' : 'Browsing');
    }
  }

  attention(session: InlineBrowserSessionSnapshot): string {
    if (session.status === 'needs_you') return session.needsYouReason || 'This page needs your attention.';
    if (session.status === 'error') return session.errorMessage || "The page couldn't load.";
    if (session.status === 'human_control') return 'Sulla is waiting and will not touch this page until you hand it back.';
    return '';
  }

  time(timestamp: number): string {
    return this.timeFormatter.format(new Date(timestamp));
  }
}
