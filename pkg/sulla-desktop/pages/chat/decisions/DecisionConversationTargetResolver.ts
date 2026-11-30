// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionCardConversationOwnerResolver } from '@pkg/shared/DecisionCardConversationOwnerResolver';

/** Finds the visible conversation that shows a decision's card, not its hidden requester thread. */
export class DecisionConversationTargetResolver {
  constructor(private readonly ownerResolver = new DecisionCardConversationOwnerResolver()) {}

  resolve(record: DecisionRecord): string {
    return this.ownerResolver.resolve(record);
  }
}
