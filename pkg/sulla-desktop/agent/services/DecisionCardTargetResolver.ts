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

/**
 * Picks the nearest human-visible conversation for a decision's card: the
 * asker's own chat when the human can see it (a top-level chat or an agent
 * tab), otherwise the visible chat above a hidden sub-agent at any depth.
 * The answer comes from persisted job ancestry, never from tool input.
 */
export class DecisionCardTargetResolver {
  constructor(private readonly hops: DecisionCardHopReader, private readonly maxDepth = 32) {}

  async resolve(record: Pick<DecisionRecord, 'conversationId' | 'channel'>): Promise<DecisionCardTarget> {
    let target: DecisionCardTarget = { threadId: record.conversationId, channel: record.channel };
    const visited = new Set([target.threadId]);
    for (let depth = 0; depth < this.maxDepth; depth++) {
      const hop = await this.hops.cardHop?.(target.threadId) ?? null;
      if (!hop || hop.visible || !hop.parentThreadId || visited.has(hop.parentThreadId)) return target;
      target = { threadId: hop.parentThreadId, channel: hop.parentChannel || target.channel };
      visited.add(target.threadId);
    }
    return target;
  }
}
