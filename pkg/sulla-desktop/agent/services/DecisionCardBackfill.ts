// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { DecisionChatCard, DecisionCardTarget } from './DecisionChatCard';

export interface DecisionCardBackfillStore {
  liveWithoutCard(now: number, limit?: number): Promise<DecisionRecord[]>;
  addMissing(card: DecisionChatCard, now: number): Promise<boolean>;
}

export interface DecisionCardBackfillComposer {
  compose(record: DecisionRecord, target: DecisionCardTarget): DecisionChatCard;
}

export interface DecisionCardBackfillTargets {
  resolve(record: DecisionRecord): Promise<DecisionCardTarget>;
}

/**
 * Gives every live decision its one chat card, including decisions saved
 * before the card outbox existed whose old best-effort card send failed.
 * It writes an outbox entry only for a live decision that has none, so it is
 * safe to run on startup, every sweep, on conversation open and when an open
 * question is reused; settled history is never put back in chat. Delivery
 * then goes through the normal outbox replay, which the transcript
 * deduplicates by decision id.
 */
export class DecisionCardBackfill {
  private running?: Promise<DecisionChatCard[]>;

  constructor(
    private readonly store: DecisionCardBackfillStore,
    private readonly composer: DecisionCardBackfillComposer,
    private readonly targets: DecisionCardBackfillTargets,
    private readonly now: () => number = Date.now,
  ) {}

  /** Write the missing card of every live decision; returns the cards this call created. */
  run(): Promise<DecisionChatCard[]> {
    if (this.running) return this.running;
    this.running = this.fill().finally(() => { this.running = undefined });
    return this.running;
  }

  /** Write one live decision's card if it has none; returns it only when this call created it. */
  async ensure(record: DecisionRecord): Promise<DecisionChatCard | undefined> {
    const card = this.composer.compose(record, await this.targets.resolve(record));
    return await this.store.addMissing(card, this.now()) ? card : undefined;
  }

  private async fill(): Promise<DecisionChatCard[]> {
    const created: DecisionChatCard[] = [];
    for (const record of await this.store.liveWithoutCard(this.now())) {
      try {
        const card = await this.ensure(record);
        if (card) created.push(card);
      } catch { /* One unreadable record must not stop the others; the next sweep retries it. */ }
    }
    return created;
  }
}
