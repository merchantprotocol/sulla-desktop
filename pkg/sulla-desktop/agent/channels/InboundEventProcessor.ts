// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { ChannelAdapter, ChannelEventHandler, ConversationBindingRepository, InboundMessageDelivery, InboundRouter, RemoteA2aInboundSink } from './types';
export class InboundEventProcessor implements ChannelEventHandler {
  constructor(private readonly adapter: ChannelAdapter<Record<string, unknown>>, private readonly receipts: ConversationBindingRepository,
    private readonly router: InboundRouter, private readonly delivery: InboundMessageDelivery,
    private readonly acknowledge?: (ids: string[]) => Promise<void>, private readonly a2a?: RemoteA2aInboundSink) {}
  async handle(frame: Record<string, unknown>): Promise<void> {
    const event = frame.event as Record<string, unknown>;
    if (!event) { await this.ackFrame(frame); return; }
    const message = this.adapter.normalize(event, frame);
    if (!message) { await this.ackFrame(frame); return; }
    const route = await this.router.route(message);
    if (route?.a2aEnvelope) {
      if (!this.a2a) throw new Error('Slack A2A inbound sink is unavailable');
      await this.a2a.receiveRemoteA2a(route.a2aEnvelope);
      await this.ackFrame(frame);
      return;
    }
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
      if (route?.binding) await this.delivery.deliver(route.binding, message, route.content, route.trustLevel);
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
  private async ackFrame(frame: Record<string, unknown>): Promise<void> { if (typeof frame.id === 'string' && this.acknowledge) await this.acknowledge([frame.id]); }
}
