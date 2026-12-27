// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

/** Conversation metadata carried on every routed `<channel:…>` peer message. */
export interface PeerExchangeMetadata {
  /** Stable, order-independent key for the two participants (thread ids, or channel when no thread is known). */
  pairKey: string;
  /** One id per exchange; a fresh (non-reply) message or new human/manager input starts a new one. */
  exchangeId: string;
  /** 1 for a fresh message; a reply is the received hop + 1. */
  hop: number;
  /** The peer message id this one answers, when the sender was replying to it. */
  inReplyTo?: string;
  /** Set when the hop limit was reached: stored as read-only context, never wakes the receiver. */
  contextOnly?: boolean;
}

export interface PeerExchangeObservation {
  messageId: string;
  /** Sender participant: its thread id, or `channel:<id>` when the thread is unknown. */
  sender: string;
  /** Receiver participant, as resolved for delivery. */
  receiver: string;
  /** The peer message id the sender says it is answering (from its last input). */
  inReplyTo?: string;
}

export interface PeerExchangeDecision {
  metadata: PeerExchangeMetadata;
  /** False once the exchange reached the hop limit: queue without waking. */
  wake: boolean;
  /** True only for the first suppressed message of an exchange, so callers log once. */
  firstSuppression: boolean;
}

interface TrackedPeerMessage {
  sender: string;
  receiver: string;
  pairKey: string;
  exchangeId: string;
  hop: number;
}

/**
 * Counts hops of agent-to-agent exchanges so two parties acknowledging each
 * other cannot wake one another forever. A message is a reply only when it
 * names (inReplyTo) the last message the sender received from this same
 * receiver; anything else is a fresh exchange at hop 1. The receive side is
 * authoritative: a sender cannot lower its own hop count.
 *
 * With the default limit of 6 hops (3 round trips), hops 1-5 wake their
 * receiver and hop 6+ land as read-only context, so an A<->B ack ping-pong
 * wakes each side at most 3 times (counting the side that started it).
 */
export class PeerExchangeTracker {
  private readonly messages = new Map<string, TrackedPeerMessage>();
  private readonly suppressedExchanges = new Set<string>();

  constructor(
    private readonly hopLimit = 6,
    private readonly maxTrackedMessages = 2_000,
    private readonly newExchangeId: () => string = () => randomUUID(),
  ) {}

  observe(observation: PeerExchangeObservation): PeerExchangeDecision {
    const pairKey = this.pairKey(observation.sender, observation.receiver);
    const previous = observation.inReplyTo ? this.messages.get(observation.inReplyTo) : undefined;
    const isReply = !!previous
      && previous.pairKey === pairKey
      && previous.sender === observation.receiver
      && previous.receiver === observation.sender;
    const hop = isReply ? previous!.hop + 1 : 1;
    const exchangeId = isReply ? previous!.exchangeId : this.newExchangeId();
    const wake = hop < this.hopLimit;
    let firstSuppression = false;
    if (!wake && !this.suppressedExchanges.has(exchangeId)) {
      this.suppressedExchanges.add(exchangeId);
      firstSuppression = true;
      this.trimSuppressed();
    }
    this.remember(observation.messageId, { sender: observation.sender, receiver: observation.receiver, pairKey, exchangeId, hop });
    return {
      metadata: {
        pairKey,
        exchangeId,
        hop,
        ...(isReply ? { inReplyTo: observation.inReplyTo } : {}),
        ...(wake ? {} : { contextOnly: true }),
      },
      wake,
      firstSuppression,
    };
  }

  /** Hop count already recorded for a routed message, if this process saw it. */
  hopOf(messageId: string): number | undefined { return this.messages.get(messageId)?.hop; }

  get limit(): number { return this.hopLimit; }

  participant(threadId: string | undefined, channel: string): string {
    const thread = String(threadId || '').trim();
    return thread || `channel:${ channel }`;
  }

  private pairKey(left: string, right: string): string {
    return [left, right].sort().join('<->');
  }

  private remember(messageId: string, message: TrackedPeerMessage): void {
    this.messages.delete(messageId);
    this.messages.set(messageId, message);
    while (this.messages.size > this.maxTrackedMessages) {
      const oldest = this.messages.keys().next().value;
      if (oldest === undefined) break;
      this.messages.delete(oldest);
    }
  }

  private trimSuppressed(): void {
    while (this.suppressedExchanges.size > this.maxTrackedMessages) {
      const oldest = this.suppressedExchanges.values().next().value;
      if (oldest === undefined) break;
      this.suppressedExchanges.delete(oldest);
    }
  }
}
