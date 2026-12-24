// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AmbiguousAgentInboxTargetError, NoAgentInboxTargetError, type AgentInboxReceiverResolver } from './AgentInboxReceiverResolver';
import { PeerExchangeTracker } from './PeerExchangeTracker';
import { PeerNonDeliveryNoticeGate } from './PeerNonDeliveryNoticeGate';

import type { AgentInboxDeliveryReceipt, AgentInboxEntry, AgentInboxTarget, AgentMessageEnvelope } from './AgentInbox';

export type PeerInboxReceipt = AgentInboxDeliveryReceipt | 'delivered' | 'queued' | 'duplicate';
export interface PeerDeliveryStatus { status: 'delivered' | 'failed'; reason?: string }

/** The inbox operations the handler needs: wake-capable receive, and store-only queue. */
export interface PeerInboxPort {
  receive(entry: AgentInboxEntry): Promise<'duplicate' | 'queued' | 'delivered'>;
  queue(entry: AgentInboxEntry): Promise<boolean>;
}

export interface PeerInboxMessageHandlerDependencies {
  inbox(): PeerInboxPort;
  resolver(): AgentInboxReceiverResolver;
  emit(channel: string, type: string, data: unknown): void;
  receiptStatus(receipt: PeerInboxReceipt): PeerDeliveryStatus;
  /** Routes messages for the singleton Heartbeat thread into its own inbox. */
  heartbeat?: PeerHeartbeatInboxPort;
}

export interface PeerHeartbeatInboxPort {
  targetsSingleton(target: AgentInboxTarget): boolean;
  /** Stores the entry for the Heartbeat singleton; wakes it only when `wake`. Returns false for a duplicate. */
  enqueue(entry: AgentInboxEntry, wake: boolean): Promise<boolean>;
}

/**
 * Receives a routed `<channel:…>` peer message (`agent_inbox_message`) and
 * delivers it to the resolved receiver's durable inbox.
 *
 * - Hop counting is authoritative here: the sender only supplies inReplyTo;
 *   a reply's hop is the received hop + 1. Past the tracker's hop limit
 *   (3 round trips) the row is stored as read-only context without waking
 *   the receiver, and the suppression is logged once per exchange.
 * - "Peer message was not delivered" notices wake the sender at most once
 *   per original message; repeats are stored as read-only context.
 */
export class PeerInboxMessageHandler {
  constructor(
    private readonly dependencies: PeerInboxMessageHandlerDependencies,
    private readonly exchanges = new PeerExchangeTracker(),
    private readonly nonDeliveryNotices = new PeerNonDeliveryNoticeGate(),
  ) {}

  async handle(channelId: string, data: any): Promise<void> {
    const received = data?.envelope;
    if (!received?.ids?.messageId || !received?.body || received?.kind !== 'peer') return;
    let target: AgentInboxTarget;
    try {
      target = await this.dependencies.resolver().resolve(channelId, received.targetId, received.replyToThreadId ?? data?.targetThreadId);
    } catch (error) {
      if (error instanceof AmbiguousAgentInboxTargetError || error instanceof NoAgentInboxTargetError) {
        if (!await this.notifyNonDelivery(channelId, received, error.message)) {
          console.warn('[BackendGraphWS] peer routing error could not wake sender: sender thread/channel missing', { senderChannel: received.senderChannel, senderThreadId: received.senderThreadId });
        }
        return;
      }
      throw error;
    }

    const exchange = this.exchanges.observe({
      messageId: received.ids.messageId,
      sender: this.exchanges.participant(received.senderThreadId, String(received.senderChannel || received.from || '')),
      receiver: this.exchanges.participant(target.threadId, target.channel),
      inReplyTo: typeof received.ids.peerExchange?.inReplyTo === 'string' ? received.ids.peerExchange.inReplyTo : undefined,
    });
    // Never trust sender-claimed hop/context flags; replace them with ours.
    const envelope: AgentMessageEnvelope = { ...received, ids: { ...received.ids, readOnlyContext: undefined, peerExchange: exchange.metadata } };
    if (exchange.firstSuppression) {
      console.log(`[PeerInboxMessageHandler] peer exchange ${ exchange.metadata.exchangeId } (${ exchange.metadata.pairKey }) reached ${ exchange.metadata.hop } hops; further replies land as read-only context without waking until a fresh message or new human/manager input`);
    }

    let receipt: PeerInboxReceipt;
    try {
      const heartbeat = this.dependencies.heartbeat;
      receipt = heartbeat?.targetsSingleton(target)
        ? (await heartbeat.enqueue({ envelope, target }, exchange.wake) ? 'queued' : 'duplicate')
        : exchange.wake
        ? await this.dependencies.inbox().receive({ envelope, target })
        : (await this.dependencies.inbox().queue({ envelope, target }) ? 'queued' : 'duplicate');
    } catch (error) {
      await this.notifyNonDelivery(channelId, envelope, error instanceof Error ? error.message : String(error));
      return;
    }

    this.dependencies.emit(channelId, 'subconscious_message', {
      content: envelope.body, role: 'assistant', kind: 'channel_message',
      thread_id: target.threadId,
      senderId: envelope.from,
      senderChannel: envelope.senderChannel,
      senderLabel: envelope.senderLabel,
      senderJobId: envelope.senderJobId,
      fromThreadId: envelope.senderThreadId,
      targetId: envelope.targetId,
    });
    if (envelope.senderChannel && envelope.senderThreadId) {
      const delivery = this.dependencies.receiptStatus(receipt);
      if (delivery.status === 'failed') await this.notifyNonDelivery(channelId, envelope, `${ delivery.reason || 'delivery failed' }.`);
      else this.emitDeliveryStatus(envelope, delivery);
    }
  }

  private emitDeliveryStatus(envelope: AgentMessageEnvelope, delivery: PeerDeliveryStatus): void {
    if (!envelope.senderChannel || !envelope.senderThreadId) return;
    this.dependencies.emit(envelope.senderChannel, 'subconscious_message', {
      content: `a2a delivery ${ envelope.ids.messageId } ${ delivery.status }${ delivery.reason ? ` (${ delivery.reason })` : '' }`, role: 'assistant', kind: 'a2a_delivery_status', thread_id: envelope.senderThreadId,
      a2aDeliveryStatus: { messageId: envelope.ids.messageId, ...delivery },
    });
  }

  /**
   * The notice row id derives from the original message, so a redelivered
   * original never adds a second row; the gate wakes the sender only for the
   * first failure of that message (an identical resend counts as the same),
   * and a failed reply already past the hop limit never wakes it. Returns
   * false when the sender cannot be addressed.
   */
  private async notifyNonDelivery(channelId: string, envelope: AgentMessageEnvelope, reason: string): Promise<boolean> {
    const senderChannel = String(envelope.senderChannel || '');
    const senderThreadId = String(envelope.senderThreadId || '');
    if (!senderChannel || !senderThreadId) return false;
    this.emitDeliveryStatus(envelope, { status: 'failed', reason });
    const originalMessageId = envelope.ids.messageId;
    const firstNotice = this.nonDeliveryNotices.shouldWake({
      originalMessageId,
      senderThreadId,
      receiverSelector: envelope.targetId ? `${ channelId }#${ envelope.targetId }` : channelId,
      body: envelope.body,
    });
    const hop = envelope.ids.peerExchange?.hop ?? this.exchanges.hopOf(originalMessageId);
    const wake = firstNotice && !(typeof hop === 'number' && hop >= this.exchanges.limit);
    const notice: AgentInboxEntry = {
      envelope: {
        from: channelId,
        kind: 'blocker',
        body: `Peer message was not delivered: ${ reason } Re-address the message using <channel:${ channelId }#threadId-or-jobId>... if needed.`,
        senderChannel: channelId,
        ids: {
          messageId: this.nonDeliveryNotices.noticeMessageId(originalMessageId),
          undeliveredPeerMessageId: originalMessageId,
          ...(wake ? {} : { readOnlyContext: true }),
        },
      },
      target: { channel: senderChannel, threadId: senderThreadId, agentId: senderChannel },
    };
    if (wake) {
      await this.dependencies.inbox().receive(notice);
      return true;
    }
    console.log(`[PeerInboxMessageHandler] repeat non-delivery notice for peer message ${ originalMessageId } stored without waking ${ senderChannel }#${ senderThreadId.slice(-8) }`);
    await this.dependencies.inbox().queue(notice);
    return true;
  }
}
