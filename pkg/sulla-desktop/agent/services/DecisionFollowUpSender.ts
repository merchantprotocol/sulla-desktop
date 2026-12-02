// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

interface FollowUpBus {
  send(channel: string, message: { type: string; data: Record<string, unknown> }): Promise<boolean>;
}

/** Uses the ordinary inbound chat path: steer a live turn or dispatch a fresh one when idle. */
export class DecisionFollowUpSender {
  constructor(private readonly bus?: FollowUpBus) {}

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
