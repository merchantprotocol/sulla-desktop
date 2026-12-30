// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { DecisionCardTarget } from './DecisionChatCard';

/** One step of delegated-job ancestry for a thread; null for a chat the human talks to directly. */
export interface DecisionCardHop {
  /** True only when a hidden task was promoted into a human-facing tab. */
  promotedToTab:   boolean;
  parentThreadId?: string | null;
  parentChannel?:  string | null;
}

export interface DecisionCardHopReader {
  cardHop?(threadId: string): Promise<DecisionCardHop | null>;
}

type ResolvableRecord = Pick<DecisionRecord, 'conversationId' | 'channel'>;

/** Places a promoted hidden task's decision card in its own tab; other tasks stay with their immediate parent. */
export class DecisionCardTargetResolver {
  constructor(private readonly hops: DecisionCardHopReader) {}

  async resolve(record: ResolvableRecord): Promise<DecisionCardTarget> {
    const hop = await this.hop(record.conversationId);
    if (hop?.promotedToTab) {
      return { threadId: record.conversationId, channel: record.channel };
    }
    return hop?.parentThreadId
      ? { threadId: hop.parentThreadId, channel: hop.parentChannel || record.channel }
      : { threadId: record.conversationId, channel: record.channel };
  }

  private async hop(threadId: string): Promise<DecisionCardHop | null> {
    return await this.hops.cardHop?.(threadId) ?? null;
  }
}
