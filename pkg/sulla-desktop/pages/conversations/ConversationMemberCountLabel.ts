// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Formats a server's member count for the channel sidebar header ("1 member", "1,204 members"). */
export class ConversationMemberCountLabel {
  constructor(private readonly numbers: Intl.NumberFormat = new Intl.NumberFormat('en-US')) {}

  /** Null for counts the header must not show: unknown, negative, fractional or zero. */
  format(count: number | undefined): string | null {
    if (count === undefined || !Number.isInteger(count) || count <= 0) return null;
    return `${ this.numbers.format(count) } ${ count === 1 ? 'member' : 'members' }`;
  }
}
