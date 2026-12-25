// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

import type { Message } from '../models/Message';

/** Detects open decision cards that have been followed by genuine human chat replies. */
export class ChatDecisionStaleness {
  private static isSyntheticDecisionMessage(message: Message): boolean {
    const id = String(message.id ?? '');
    return id.includes('decision-answer') || id.includes('decision-follow-up');
  }

  /** Counts genuine human user messages created after the given decision record. */
  countHumanRepliesAfter(
    record: Pick<DecisionRecord, 'createdAt'>,
    messages: readonly Message[],
  ): number {
    if (!Number.isFinite(record.createdAt) || record.createdAt <= 0) return 0;
    let count = 0;
    for (const message of messages) {
      if (message.kind !== 'user') continue;
      if (ChatDecisionStaleness.isSyntheticDecisionMessage(message)) continue;
      if (Number.isFinite(message.createdAt) && message.createdAt > record.createdAt) count++;
    }
    return count;
  }

  /** True when at least one genuine human reply was sent after the card was created. */
  isStale(
    record: Pick<DecisionRecord, 'createdAt'>,
    messages: readonly Message[],
  ): boolean {
    return this.countHumanRepliesAfter(record, messages) > 0;
  }
}
