// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { PublishApprovalOutcomeSender } from './PublishApprovalOutcomeDelivery';
import type { PublishApprovalOutcomeMessage } from './PublishApprovalOutcomeMessage';

/** The DecisionService surface the coordinator needs: the change feed and the persisted delivery marker. */
export interface PublishOutcomeFeed {
  subscribe(listener: (record: DecisionRecord) => void): () => void;
  markPublishOutcomeDelivered(id: string, state: string): Promise<boolean>;
}

/**
 * Routes terminal publish decisions using requester and conversation identity stored on the decision record.
 * Each outcome is told once, across restarts: the record remembers which outcome its asker already heard.
 */
export class PublishApprovalCoordinator {
  private static readonly MAX_DELIVERED_IDS = 500;
  private readonly pending = new Set<string>();
  private readonly delivered = new Set<string>();
  private unsubscribe?: () => void;

  constructor(
    private readonly decisions: PublishOutcomeFeed,
    private readonly outcomes: PublishApprovalOutcomeSender,
    private readonly wording: Pick<PublishApprovalOutcomeMessage, 'for'>,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.decisions.subscribe(record => { void this.handle(record) });
  }

  private async handle(record: DecisionRecord): Promise<void> {
    if (!record.payload?.filesPublishRequestId || record.kind !== 'approval') return;
    const state = this.outcomeState(record);
    if (!state) return;
    const told = record.payload.outcomeDelivered;
    if (told && typeof told === 'object' && (told as Record<string, unknown>).state === state) return;
    const key = `${ record.id }:${ state }`;
    if (this.pending.has(key) || this.delivered.has(key)) return;
    this.pending.add(key);
    try {
      // A failure told earlier in this process may not be on this snapshot yet; the wording must still say "update".
      const toldBefore = told && typeof told === 'object' ? (told as Record<string, unknown>).state : undefined;
      const subject = toldBefore === undefined && this.delivered.has(`${ record.id }:failed`)
        ? { ...record, payload: { ...record.payload, outcomeDelivered: { state: 'failed' } } }
        : record;
      const delivered = await this.outcomes.deliver(record, await this.wording.for(subject));
      if (!delivered) return;
      this.rememberDelivered(key);
      try {
        await this.decisions.markPublishOutcomeDelivered(record.id, state);
      } catch { /* The in-memory set still prevents a repeat in this process. */ }
    } finally {
      this.pending.delete(key);
    }
  }

  /** The outcome an asker should hear, or null while Files has not answered yet. */
  private outcomeState(record: DecisionRecord): string | null {
    const status = record.payload?.publishApprovalStatus;
    if (record.status === 'expired') return 'expired';
    if (record.status === 'denied') return status === 'superseded' ? 'superseded' : 'declined';
    if (record.status !== 'approved') return null;
    if (status === 'published' || status === 'failed') return status;
    // 'pending' means Files has not confirmed yet; records from before the publish-approval flow have no status.
    return status === undefined ? 'approved' : null;
  }

  private rememberDelivered(key: string): void {
    this.delivered.add(key);
    while (this.delivered.size > PublishApprovalCoordinator.MAX_DELIVERED_IDS) {
      const oldest = this.delivered.values().next().value;
      if (oldest === undefined) return;
      this.delivered.delete(oldest);
    }
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.pending.clear();
    this.delivered.clear();
  }
}
