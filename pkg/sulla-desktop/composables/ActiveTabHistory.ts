// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Most-recently-active tab ids, so closing the active tab from code can fall
 * back to the tab the human was on before it (not a random neighbour).
 */
export class ActiveTabHistory {
  private readonly order: string[] = [];

  constructor(private readonly limit = 50) {}

  /** The tab just became active. */
  visit(tabId: string | undefined): void {
    if (!tabId) return;
    const existing = this.order.indexOf(tabId);
    if (existing !== -1) this.order.splice(existing, 1);
    this.order.unshift(tabId);
    if (this.order.length > this.limit) this.order.length = this.limit;
  }

  /** The most recently active open tab other than `excludeId`, or undefined. */
  previous(excludeId: string, openTabIds: readonly string[]): string | undefined {
    const open = new Set(openTabIds);
    return this.order.find(id => id !== excludeId && open.has(id));
  }

  forget(tabId: string): void {
    const index = this.order.indexOf(tabId);
    if (index !== -1) this.order.splice(index, 1);
  }
}
