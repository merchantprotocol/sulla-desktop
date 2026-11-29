// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { reactive } from 'vue';

import type { PublishApprovalStatus, PublishApprovalView } from '@pkg/shared/publishApproval';

export type PublishSettleAction = 'approved' | 'denied';

/** Settles one publish approval as the human, through the existing DecisionService path. */
export interface PublishApprovalSettler {
  settle(action: PublishSettleAction, note?: string): Promise<void>;
}

/**
 * Durable status as the card reads it. `publishing` is the record approved with no publish outcome yet:
 * the human said yes, Files hasn't confirmed, so the card must never show Published (or green) for it.
 */
export type PublishCardStatus = PublishApprovalStatus | 'publishing';

/** What the card shows. `publishing`/`declining` also cover the local window while the one settle call is in flight. */
export type PublishCardDisplayState = PublishCardStatus | 'declining';

export interface PublishCardState {
  /** The one settle call this card made, if any. Never cleared after success. */
  sent: PublishSettleAction | null;
  inFlight: PublishSettleAction | null;
  declineOpen: boolean;
  note: string;
  error: string;
}

/**
 * Owns the card's decision. A card sends at most one successful settle call: double clicks, a click
 * from the pane and a click in the card all collapse into it. Published is never shown from local state;
 * it only comes from the durable record, so a failed or lost request keeps the card actionable.
 */
export class PublishApprovalCardController {
  readonly state: PublishCardState = reactive({ sent: null, inFlight: null, declineOpen: false, note: '', error: '' });

  constructor(private readonly settler: PublishApprovalSettler, private readonly clock: () => number = () => Date.now()) {}

  /** Durable status. A pending record that names a newer draft, or is past its deadline, can't be settled. */
  status(view: PublishApprovalView, now = this.clock()): PublishCardStatus {
    const status: PublishCardStatus = view.status;
    if (status === 'pending' && view.supersededBy) return 'superseded';
    if (status === 'pending' && view.expiresAt !== null && view.expiresAt <= now) return 'expired';
    return status;
  }

  /** Settled means the outcome is final: neither waiting for the human nor waiting for Files. */
  settled(view: PublishApprovalView, now = this.clock()): boolean {
    const status = this.status(view, now);
    return status !== 'pending' && status !== 'publishing';
  }

  display(view: PublishApprovalView, now = this.clock()): PublishCardDisplayState {
    const status = this.status(view, now);
    if (status !== 'pending') return status;
    if (this.state.inFlight === 'approved' || this.state.sent === 'approved') return 'publishing';
    if (this.state.inFlight === 'denied' || this.state.sent === 'denied') return 'declining';
    return 'pending';
  }

  canAct(view: PublishApprovalView, draftReady: boolean, now = this.clock()): boolean {
    return this.status(view, now) === 'pending' && this.state.inFlight === null && this.state.sent === null && draftReady;
  }

  async approve(view: PublishApprovalView, draftReady: boolean): Promise<boolean> {
    if (!this.canAct(view, draftReady)) return false;
    return this.send('approved');
  }

  openDecline(view: PublishApprovalView): void {
    if (this.status(view) !== 'pending' || this.state.inFlight || this.state.sent) return;
    this.state.declineOpen = true;
  }

  cancelDecline(): void {
    if (this.state.inFlight) return;
    this.state.declineOpen = false;
  }

  /** Declining never needs the draft to load: a missing draft can always be turned down. */
  async decline(view: PublishApprovalView): Promise<boolean> {
    if (!this.canAct(view, true)) return false;
    return this.send('denied', this.state.note.trim() || undefined);
  }

  private async send(action: PublishSettleAction, note?: string): Promise<boolean> {
    this.state.inFlight = action;
    this.state.error = '';
    try {
      await this.settler.settle(action, note);
      this.state.sent = action;
      return true;
    } catch (error) {
      this.state.error = this.failureMessage(action, error);
      return false;
    } finally {
      this.state.inFlight = null;
    }
  }

  private failureMessage(action: PublishSettleAction, error: unknown): string {
    const detail = error instanceof Error && error.message ? error.message : 'Your answer wasn\'t saved. Please retry.';
    return `${ action === 'approved' ? 'Not published.' : 'Not declined.' } ${ detail }`;
  }
}
