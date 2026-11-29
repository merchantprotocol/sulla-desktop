// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface ConversationCreateRequestState {
  busy: boolean;
  error?: string;
}

/**
 * Guarantees one create request per confirm. A claim is held from the first
 * confirm until the parent reports the request failed (not busy, with an
 * error) or the dialog is reopened; a success closes the dialog.
 */
export class ConversationCreateSubmitGate {
  private claimed = false;
  private sawBusy = false;

  claim(): boolean {
    if (this.claimed) return false;
    this.claimed = true;
    this.sawBusy = false;
    return true;
  }

  release(): void {
    this.claimed = false;
    this.sawBusy = false;
  }

  /** Releases the claim once the parent's request has finished with an error, so the person can retry. */
  observe(state: ConversationCreateRequestState): void {
    if (!this.claimed) return;
    if (state.busy) {
      this.sawBusy = true;
      return;
    }
    if (state.error?.trim() && this.sawBusy) this.release();
  }

  get isClaimed(): boolean {
    return this.claimed;
  }
}
