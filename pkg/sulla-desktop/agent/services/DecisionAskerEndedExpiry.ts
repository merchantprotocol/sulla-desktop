// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

/**
 * Recognizes a decision the expiry sweep closed because the agent task that asked it has ended
 * (DecisionExpiryRepository marks it `expiredReason: 'asker_ended'`). Such an item takes no
 * answer and delivers nothing; the human gets one plain explanation instead.
 */
export class DecisionAskerEndedExpiry {
  static readonly MESSAGE = 'This request expired because the agent that asked it has ended.';

  applies(record: Pick<DecisionRecord, 'status' | 'expiredReason'> | undefined | null): boolean {
    return !!record && record.status === 'expired' && record.expiredReason === 'asker_ended';
  }

  get message(): string {
    return DecisionAskerEndedExpiry.MESSAGE;
  }
}
