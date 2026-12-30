// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { ChannelAdapter, ChannelEventHandler, ConversationBindingRepository, InboundMessageDelivery, InboundRouter, RemoteA2aInboundSink } from './types';
import type { A2aInboundEnvelope } from '../../shared/conversationServerA2a';
import type { ConversationServersA2aDeliveryObserver } from '../../main/cloud/ConversationServersA2aDeliveryObserver';
export class InboundEventProcessor implements ChannelEventHandler {
  constructor(private readonly adapter: ChannelAdapter<Record<string, unknown>>, private readonly receipts: ConversationBindingRepository,
    private readonly router: InboundRouter, private readonly delivery: InboundMessageDelivery,
    private readonly acknowledge?: (ids: string[]) => Promise<void>, private readonly a2a?: RemoteA2aInboundSink,
    private readonly a2aObserver?: ConversationServersA2aDeliveryObserver) {}
  async handle(frame: Record<string, unknown>): Promise<void> {
    const event = frame.event as Record<string, unknown>;
    if (!event) { await this.ackFrame(frame); return; }
    const message = this.adapter.normalize(event, frame);
    if (!message) { await this.ackFrame(frame); return; }
    const route = await this.router.route(message);
    if (route?.a2aEnvelope) {
      await this.deliverA2a(route.a2aEnvelope);
      await this.ackFrame(frame);
      return;
    }
    if (!route?.binding) { await this.ackFrame(frame); return; }
    if (!(await this.receipts.claimReceipt(message.channel, message.eventId))) {
      if (await this.receipts.isReceiptComplete(message.channel, message.eventId)) await this.ackFrame(frame);
      return;
    }
    let deduplicationReceiptClaimed = false;
    try {
      if (message.deduplicationKey) {
        deduplicationReceiptClaimed = await this.receipts.claimReceipt(message.channel, message.deduplicationKey);
        if (!deduplicationReceiptClaimed) {
          if (await this.receipts.isReceiptComplete(message.channel, message.deduplicationKey)) {
            await this.receipts.completeReceipt(message.channel, message.eventId);
            await this.ackFrame(frame);
          } else {
            await this.receipts.releaseReceipt(message.channel, message.eventId);
          }
          return;
        }
      }

      await this.delivery.deliver(route.binding, message, route.content, route.trustLevel);
      if (deduplicationReceiptClaimed && message.deduplicationKey) {
        await this.receipts.completeReceipt(message.channel, message.deduplicationKey);
      }
      await this.receipts.completeReceipt(message.channel, message.eventId);
      await this.ackFrame(frame);
    } catch (error) {
      await this.receipts.releaseReceipt(message.channel, message.eventId);
      if (deduplicationReceiptClaimed && message.deduplicationKey) {
        await this.receipts.releaseReceipt(message.channel, message.deduplicationKey);
      }
      throw error;
    }
  }

  private async deliverA2a(envelope: A2aInboundEnvelope): Promise<void> {
    if (!this.a2a) throw new Error('Slack A2A inbound sink is unavailable');
    const result = await this.a2a.receiveRemoteA2a(envelope);
    this.a2aObserver?.dispatched({
      serverId: envelope.serverId,
      channelId: envelope.channelId,
      messageId: envelope.origin
        ? `${envelope.origin.channel}:${envelope.origin.eventId}:${envelope.recipientLocalAgentId}`
        : envelope.cloudMessageId,
      seq: envelope.seq,
      recipientRegistrationId: envelope.recipientRegistrationId,
      localAgentId: envelope.recipientLocalAgentId,
      result,
    });
  }

  private async ackFrame(frame: Record<string, unknown>): Promise<void> { if (typeof frame.id === 'string' && this.acknowledge) await this.acknowledge([frame.id]); }
}
