// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { DecisionCardTarget } from './DecisionChatCard';

/** One step of delegated-job ancestry for a thread; null for a chat the human talks to directly. */
export interface DecisionCardHop {
  /** True when the thread is shown to the human in its own tab. */
  visible:         boolean;
  parentThreadId?: string | null;
  parentChannel?:  string | null;
}

export interface DecisionCardHopReader {
  cardHop?(threadId: string): Promise<DecisionCardHop | null>;
}

type ResolvableRecord = Pick<DecisionRecord, 'conversationId' | 'channel'>;

/** Places task-originated decision cards in the immediate parent's thread, hidden or visible. */
export class DecisionCardTargetResolver {
  constructor(private readonly hops: DecisionCardHopReader) {}

  async resolve(record: ResolvableRecord): Promise<DecisionCardTarget> {
    const parent = await this.hop(record.conversationId);
    return parent?.parentThreadId
      ? { threadId: parent.parentThreadId, channel: parent.parentChannel || record.channel }
      : { threadId: record.conversationId, channel: record.channel };
  }

  private async hop(threadId: string): Promise<DecisionCardHop | null> {
    return await this.hops.cardHop?.(threadId) ?? null;
  }
}
