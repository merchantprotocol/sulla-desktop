// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DecisionAnswerDelivery } from './DecisionAnswerDelivery';

interface FollowUpBus {
  send(channel: string, message: { type: string; id: string; data: Record<string, unknown> }): Promise<boolean>;
}

/** Send a settled answer through the same user-message path as typed chat input. */
export class DecisionFollowUpSender {
  constructor(private readonly bus?: FollowUpBus) {}

  async send(channel: string, threadId: string, decisionId: string, content: string): Promise<boolean> {
    const bus = this.bus ?? (await import('./WebSocketClientService')).getWebSocketClientService();
    const sendId = DecisionAnswerDelivery.sendId(decisionId);
    return bus.send(channel, {
      type: 'user_message',
      id: DecisionAnswerDelivery.messageId(decisionId),
      data: {
        role: 'user',
        content,
        threadId,
        humanSend: { sendId },
        metadata: { source: 'decision_follow_up', inputSource: 'system' },
      },
    });
  }
}
