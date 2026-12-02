// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { newHumanSendId } from '@pkg/shared/HumanSend';

interface FollowUpBus {
  send(channel: string, message: { type: string; data: Record<string, unknown>; timestamp?: number }): Promise<boolean>;
}

/** Sends decision follow-ups through the existing chat bus. */
export class DecisionFollowUpSender {
  constructor(private readonly bus?: FollowUpBus) {}

  /** Send a normal user turn so a human's answer wakes or steers the original asker. */
  async sendUserMessage(channel: string, threadId: string, content: string): Promise<boolean> {
    const bus = this.bus ?? (await import('./WebSocketClientService')).getWebSocketClientService();
    const enqueuedAtMs = Date.now();
    return bus.send(channel, {
      type: 'user_message',
      data: {
        role: 'user',
        threadId,
        content,
        metadata: { source: 'decision_follow_up', inputSource: 'system' },
        humanSend: { sendId: newHumanSendId(), route: 'steer', enqueuedAtMs },
      },
      timestamp: enqueuedAtMs,
    });
  }

  async send(channel: string, threadId: string, content: string): Promise<boolean> {
    const bus = this.bus ?? (await import('./WebSocketClientService')).getWebSocketClientService();
    return bus.send(channel, {
      type: 'inject_message',
      data: {
        threadId,
        content,
        metadata: { source: 'decision_follow_up', inputSource: 'system' },
      },
    });
  }
}
