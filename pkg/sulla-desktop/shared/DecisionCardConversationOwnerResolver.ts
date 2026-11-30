// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from './decisions';

/** Resolves the one chat that owns a decision card, including rows saved before cardConversationId existed. */
export class DecisionCardConversationOwnerResolver {
  /** Legacy rule: use the last human route entry, else the root-most saved ancestor, else the request thread. */
  resolve(record: DecisionRecord): string {
    if (record.cardConversationId) return record.cardConversationId;
    const humanOwner = record.route?.chain.filter(entry => entry.kind === 'human').at(-1)?.threadId;
    if (humanOwner) return humanOwner;

    const related = record.relatedConversationIds ?? [];
    const routeThreads = new Set(record.route?.chain.map(entry => entry.threadId) ?? []);
    const rootCandidates = related.filter(id => id !== record.conversationId && !routeThreads.has(id));
    return rootCandidates.at(-1) ?? related.filter(id => id !== record.conversationId).at(-1) ?? record.conversationId;
  }
}
