// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionChatCard } from './DecisionChatCard';

export interface DecisionCardBus {
  send(connectionId: string, message: unknown): Promise<boolean>;
}

export interface DecisionCardOutbox {
  undelivered(threadId?: string, limit?: number): Promise<DecisionChatCard[]>;
  markDelivered(decisionId: string): Promise<boolean>;
  recordFailedAttempt(decisionId: string): Promise<void>;
}

/**
 * Delivers each decision's durable chat card to its thread. The card was saved
 * with its decision row, so a failed send only delays it: replay retries every
 * undelivered card on startup, when its conversation opens, and on the expiry
 * sweep. Delivery is keyed by decision id and the transcript ignores a card it
 * already shows, so a retry never adds a second card.
 */
export class DecisionChatCardWriter {
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly outbox: DecisionCardOutbox,
    private readonly bus: () => Promise<DecisionCardBus>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Send one saved card. False leaves it in the outbox for replay. */
  deliver(card: DecisionChatCard): Promise<boolean> {
    const running = this.inFlight.get(card.decisionId);
    if (running) return running;
    const attempt = this.send(card).finally(() => this.inFlight.delete(card.decisionId));
    this.inFlight.set(card.decisionId, attempt);
    return attempt;
  }

  /** Retry every undelivered card, optionally only those shown in one thread. Returns the delivered decision ids. */
  async replay(threadId?: string): Promise<string[]> {
    let cards: DecisionChatCard[];
    try { cards = await this.outbox.undelivered(threadId) } catch { return [] }
    const delivered: string[] = [];
    for (const card of cards) if (await this.deliver(card)) delivered.push(card.decisionId);
    return delivered;
  }

  private async send(card: DecisionChatCard): Promise<boolean> {
    const timestamp = typeof card.createdAt === 'number' && Number.isFinite(card.createdAt) && card.createdAt > 0
      ? card.createdAt
      : this.now();
    let sent = false;
    try {
      sent = await (await this.bus()).send(card.channel, {
        id:        `decision-card:${ card.decisionId }`,
        type:      'assistant_message',
        timestamp,
        data:      { content: '', role: 'assistant', kind: card.kind, thread_id: card.threadId, timestamp, createdAt: timestamp, ...card.card },
      }) === true;
    } catch { sent = false }
    try {
      if (sent) await this.outbox.markDelivered(card.decisionId);
      else await this.outbox.recordFailedAttempt(card.decisionId);
    } catch { /* The outbox keeps the card; the next replay retries it. */ }
    return sent;
  }
}
