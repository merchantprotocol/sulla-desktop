// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** What a VaultPage is showing: its native vault view, or its own loading/error state. */
export type VaultViewStatus = 'opening' | 'starting' | 'error' | 'opened';

/**
 * Decides when the browser page view must step aside for the vault popup.
 *
 * The page is a native view above the browser chrome, so the popup's own
 * "Waiting for Password Vault…" and error-with-Retry states (chrome DOM) are
 * invisible under it. Once the popup cannot show its native vault view (the
 * vault is starting, the open failed or timed out) the page is hidden until the
 * vault view opens or the popup closes. A normal open never hides the page.
 */
export class VaultPopupPageGate {
  private open = false;
  private blocked = false;

  constructor(private readonly onChange: (hidePage: boolean) => void) {}

  get hidesPage(): boolean { return this.open && this.blocked }

  setOpen(open: boolean): void {
    const before = this.hidesPage;
    this.open = open;
    if (!open) this.blocked = false;
    this.notify(before);
  }

  report(status: VaultViewStatus): void {
    if (!this.open) return;
    const before = this.hidesPage;
    if (status === 'starting' || status === 'error') this.blocked = true;
    else if (status === 'opened') this.blocked = false;
    // 'opening' keeps the current decision: a Retry stays visible until the vault really shows.
    this.notify(before);
  }

  private notify(before: boolean): void {
    if (before !== this.hidesPage) this.onChange(this.hidesPage);
  }
}
