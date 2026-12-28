// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import type { WebContents } from 'electron';
import type { ChatHeartbeatConfig } from '@pkg/shared/chatHeartbeat';
import type { ChatHeartbeatAuthority, ChatHeartbeatRoute } from '@pkg/agent/services/ChatHeartbeatAuthority';

import type { IpcController, IpcRegistrar } from './ipc/IpcController';

interface Subscription {
  views: Set<string>;
  remove(): void;
}

/** Maintains renderer subscriptions only; closing one view never modifies the schedule. */
export class ChatHeartbeatIpcController implements IpcController {
  private readonly subscriptions = new WeakMap<WebContents, Map<string, Subscription>>();

  constructor(private readonly ipc: IpcRegistrar, private readonly serviceFactory: () => ChatHeartbeatAuthority,
    private readonly route: (threadId: string, channel: string) => Promise<ChatHeartbeatRoute>) {}

  private threadId(input: unknown): string {
    return typeof input === 'string' ? input.trim() : '';
  }

  register(): void {
    const service = this.serviceFactory();

    this.ipc.handle('chat-heartbeat:register', async(event, input: { threadId: string; viewId: string }) => {
      const threadId = this.threadId(input?.threadId);
      if (!threadId) return { success: false, error: 'threadId is required' };
      const sender: WebContents = event.sender;
      let threads = this.subscriptions.get(sender);
      if (!threads) {
        const owned = new Map<string, Subscription>();
        this.subscriptions.set(sender, owned);
        sender.once('destroyed', () => {
          for (const entry of owned.values()) entry.remove();
          owned.clear();
        });
        threads = owned;
      }
      let subscription = threads.get(threadId);
      if (!subscription) {
        const send = (name: string, value: unknown) => {
          if (!sender.isDestroyed()) sender.send(name, value);
        };
        subscription = {
          views: new Set(),
          remove: service.subscribe(threadId, {
            status: value => send('chat-heartbeat:status', value),
            beat: value => send('chat-heartbeat:beat', value),
          }),
        };
        threads.set(threadId, subscription);
      }
      subscription.views.add(input.viewId);
      return { success: true, status: await service.read(threadId) };
    });

    this.ipc.handle('chat-heartbeat:set', async(event, input: { threadId: string; config: ChatHeartbeatConfig }) => {
      const threadId = this.threadId(input?.threadId);
      if (!this.subscriptions.get(event.sender)?.has(threadId)) return { success: false, error: 'chat heartbeat is not registered' };
      // The renderer may hold a stale status: only interval and message come from it; main owns contract and stop reason.
      const { intervalMinutes, message } = input?.config ?? {} as ChatHeartbeatConfig;
      const status = await service.configure(threadId, {
        intervalMinutes, ...(typeof message === 'string' ? { message } : {}), setBy: 'human',
      }, () => this.route(threadId, 'sulla-desktop'));
      return { success: true, status };
    });

    this.ipc.handle('chat-heartbeat:unregister', (event, input: { threadId: string; viewId: string }) => {
      const threads = this.subscriptions.get(event.sender);
      const threadId = this.threadId(input?.threadId);
      const subscription = threads?.get(threadId);
      if (subscription) {
        subscription.views.delete(input.viewId);
        if (!subscription.views.size) {
          subscription.remove();
          threads?.delete(threadId);
        }
      }
      return { success: true };
    });
  }
}
