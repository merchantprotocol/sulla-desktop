// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  ActiveChatHeartbeatView, ChatHeartbeatStatus, ChatHeartbeatStopReason,
} from '@pkg/shared/chatHeartbeat';

import type { ChatHeartbeatAuthority } from './ChatHeartbeatAuthority';

export interface ChatHeartbeatAdminPorts {
  /** Ensures job lifecycle subscriptions exist before the list is read. */
  ready?(): Promise<void>;
  /** Display label for a thread without a captured agent/task label (e.g. a chat title). */
  labelFor?(threadId: string): Promise<string | null>;
}

/**
 * Main-process facade for the Live Agents heartbeat list. Reach it with
 * `chatHeartbeatProvider.admin()` (agent/app/Providers/ChatHeartbeatServiceProvider).
 */
export class ChatHeartbeatAdminService {
  constructor(private readonly authority: ChatHeartbeatAuthority, private readonly ports: ChatHeartbeatAdminPorts = {}) {}

  /** Every enabled heartbeat across chats and delegated job threads, oldest first. */
  async listActive(): Promise<ActiveChatHeartbeatView[]> {
    await this.ports.ready?.();
    const views = await this.authority.listActive();
    return Promise.all(views.map(async(view) => {
      if (view.label !== view.threadId || !this.ports.labelFor) return view;
      const label = await this.ports.labelFor(view.threadId).catch(() => null);
      return label?.trim() ? { ...view, label: label.trim() } : view;
    }));
  }

  /** Turns one heartbeat off. The Live Agents UI passes 'turned_off_live_agents'. */
  turnOff(threadId: string, reason: ChatHeartbeatStopReason = 'turned_off_live_agents'): Promise<ChatHeartbeatStatus> {
    return this.authority.turnOff(threadId, reason);
  }

  /** Fires after any heartbeat on any thread changes; returns an unsubscribe function. */
  onChange(listener: (status: ChatHeartbeatStatus) => void): () => void {
    return this.authority.onAnyChange(listener);
  }
}
