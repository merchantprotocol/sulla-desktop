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
  /** True when the job has been detached from its originating parent. */
  detached?:       boolean;
  parentThreadId?: string | null;
  parentChannel?:  string | null;
}

export interface DecisionCardHopReader {
  cardHop?(threadId: string): Promise<DecisionCardHop | null>;
}

type ResolvableRecord = Pick<DecisionRecord, 'conversationId' | 'channel'>;

/** Places hidden task decision cards in their immediate parent's thread while keeping visible/detached tabs in their own tab. */
export class DecisionCardTargetResolver {
  constructor(private readonly hops: DecisionCardHopReader) {}

  async resolve(record: ResolvableRecord): Promise<DecisionCardTarget> {
    const hop = await this.hop(record.conversationId);
    if (!hop || hop.visible || hop.detached) {
      return { threadId: record.conversationId, channel: record.channel };
    }
    return hop.parentThreadId
      ? { threadId: hop.parentThreadId, channel: hop.parentChannel || record.channel }
      : { threadId: record.conversationId, channel: record.channel };
  }

  private async hop(threadId: string): Promise<DecisionCardHop | null> {
    return await this.hops.cardHop?.(threadId) ?? null;
  }
}
