// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aInboundEnvelope } from '@pkg/shared/conversationServerA2a';
import type { RemoteA2aInboundSink } from '@pkg/agent/channels/types';
import type { SlackRoutingDeliveryObserver } from '@pkg/agent/channels/SlackRoutingDeliveryObserver';
import type { ConversationServersA2aDispatchedEvent } from '../ConversationServersA2aDeliveryObserver';

/** Enqueues Slack-origin messages through BackendGraphWebSocketService.receiveRemoteA2a. */
export class SlackA2aInboundDelivery {
  constructor(
    private readonly backend: Pick<RemoteA2aInboundSink, 'receiveRemoteA2a'>,
    private readonly observer: Pick<SlackRoutingDeliveryObserver, 'dispatchedSlack'>,
  ) {}

  async deliver(envelope: A2aInboundEnvelope, channelName: string): Promise<'duplicate' | 'queued' | 'delivered'> {
    const result = await this.backend.receiveRemoteA2a(envelope);
    const event: ConversationServersA2aDispatchedEvent = {
      serverId: envelope.serverId,
      channelId: envelope.channelId,
      messageId: `${envelope.origin?.channel ?? 'slack'}:${envelope.origin?.eventId ?? envelope.cloudMessageId}:${envelope.recipientLocalAgentId}`,
      seq: envelope.seq,
      recipientRegistrationId: envelope.recipientRegistrationId,
      localAgentId: envelope.recipientLocalAgentId,
      result,
    };
    this.observer.dispatchedSlack(event, channelName, envelope.origin?.trustLevel ?? 'directive');
    return result;
  }
}

