// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

export interface PeerNonDeliveryNotice {
  originalMessageId: string;
  senderThreadId: string;
  /** The receiver selector the sender used (`channel` or `channel#id`). */
  receiverSelector: string;
  body: string;
}

/**
 * Decides whether a "Peer message was not delivered" notice may wake its
 * sender. A sender is woken at most once per original message, and a resend
 * of the same body to the same unresolvable selector counts as the same
 * original message, so a notice can never start its own echo loop.
 */
export class PeerNonDeliveryNoticeGate {
  private readonly notified = new Set<string>();

  constructor(private readonly maxTracked = 2_000) {}

  /** Deterministic inbox id: a redelivered original never produces a second notice row. */
  noticeMessageId(originalMessageId: string): string {
    return `peer-undelivered:${ originalMessageId }`;
  }

  /** True only the first time this original message (or an identical resend) fails. */
  shouldWake(notice: PeerNonDeliveryNotice): boolean {
    const keys = [`id:${ notice.originalMessageId }`, `body:${ this.resendKey(notice) }`];
    const seen = keys.some(key => this.notified.has(key));
    for (const key of keys) this.remember(key);
    return !seen;
  }

  private resendKey(notice: PeerNonDeliveryNotice): string {
    return createHash('sha256')
      .update(`${ notice.senderThreadId }\u0000${ notice.receiverSelector.toLowerCase() }\u0000${ notice.body.trim() }`)
      .digest('hex');
  }

  private remember(key: string): void {
    this.notified.delete(key);
    this.notified.add(key);
    while (this.notified.size > this.maxTracked) {
      const oldest = this.notified.values().next().value;
      if (oldest === undefined) break;
      this.notified.delete(oldest);
    }
  }
}
