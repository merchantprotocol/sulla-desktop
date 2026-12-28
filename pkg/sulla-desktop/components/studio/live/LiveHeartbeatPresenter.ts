// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ActiveChatHeartbeatView } from '@pkg/shared/chatHeartbeat';

/** Formats one running heartbeat for the Live Agents list. */
export class LiveHeartbeatPresenter {
  constructor(private readonly contractLimit = 120) {}

  contract(view: ActiveChatHeartbeatView): string {
    const text = view.contract.done.trim();
    if (!text) return view.contract.legacy ? 'No stop condition recorded' : '';
    return text.length > this.contractLimit ? `${ text.slice(0, this.contractLimit - 1).trimEnd() }…` : text;
  }

  contractTitle(view: ActiveChatHeartbeatView): string {
    return view.contract.done.trim() || 'Set before heartbeat contracts existed.';
  }

  interval(view: ActiveChatHeartbeatView): string {
    const minutes = view.intervalMinutes;
    if (minutes < 1) return `every ${ Math.max(1, Math.round(minutes * 60)) } s`;
    if (minutes >= 60 && minutes % 60 === 0) return `every ${ minutes / 60 } h`;
    return `every ${ Math.round(minutes * 10) / 10 } min`;
  }

  started(view: ActiveChatHeartbeatView, now: number): string {
    return `${ this.duration(now - view.startedAt) } ago`;
  }

  expires(view: ActiveChatHeartbeatView, now: number): string {
    const clock = new Date(view.expiresAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const remaining = view.expiresAt - now;
    return remaining > 0 ? `in ${ this.duration(remaining) } · ${ clock }` : `due now · ${ clock }`;
  }

  matches(view: ActiveChatHeartbeatView, query: string): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [view.label, view.agentId, view.contract.done].some(value => value?.toLowerCase().includes(q));
  }

  private duration(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return `${ seconds }s`;
    if (seconds < 3600) return `${ Math.floor(seconds / 60) } min`;
    return `${ Math.floor(seconds / 3600) }h ${ Math.floor(seconds % 3600 / 60) }m`;
  }
}
