// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';

import type { ChatDecisionStore } from '../../composables/useChatDecisions';
import type { PublishApprovalSettler, PublishSettleAction } from './PublishApprovalCardController';

/**
 * Settles through the same renderer path every chat approval card uses: ChatDecisionStore.resolve →
 * `decisions:resolve` → DecisionService.resolve as the human. No new settle entry point.
 */
export class DecisionStorePublishSettler implements PublishApprovalSettler {
  constructor(private readonly store: Pick<ChatDecisionStore, 'resolve'>, private readonly record: () => DecisionRecord) {}

  settle(action: PublishSettleAction, note?: string): Promise<void> {
    return this.store.resolve(this.record(), action, undefined, note);
  }
}
