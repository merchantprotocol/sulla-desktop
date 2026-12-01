// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Formats the header's "Updated <time>" label (e.g. "10:40 PM"); older items include the date. */
export class ChatPaneClock {
  constructor(private readonly now: () => Date = () => new Date(), private readonly locale?: string) {}

  label(iso: string | null | undefined): string {
    if (!iso) return '';
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) return '';
    const time = at.toLocaleTimeString(this.locale, { hour: 'numeric', minute: '2-digit' });
    const today = this.now();
    const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
    if (sameDay) return `Updated ${ time }`;
    return `Updated ${ at.toLocaleDateString(this.locale, { month: 'short', day: 'numeric' }) }, ${ time }`;
  }
}
