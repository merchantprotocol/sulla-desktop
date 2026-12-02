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

export interface DecisionCardTargetWarnings {
  warn(message: string): void;
}

type ResolvableRecord = Pick<DecisionRecord, 'conversationId' | 'channel'> & Partial<Pick<DecisionRecord, 'relatedConversationIds' | 'questionOrigin' | 'cardConversationId' | 'cardChannel'>>;

/**
 * Picks the nearest human-visible conversation for a decision's card: the
 * asker's own chat when the human can see it (a top-level chat or an agent
 * tab), otherwise the visible chat above a hidden sub-agent at any depth.
 * The answer comes from persisted job ancestry, never from tool input.
 *
 * The walk has no depth limit; it stops only at a proven visible thread, and
 * a cycle or a hidden thread without a parent falls back to the decision's
 * saved ancestry. A thread proven hidden is never returned while any other
 * known conversation exists; the last resort is the root-most known one.
 */
export class DecisionCardTargetResolver {
  constructor(
    private readonly hops: DecisionCardHopReader,
    private readonly warnings: DecisionCardTargetWarnings = console,
  ) {}

  async resolve(record: ResolvableRecord): Promise<DecisionCardTarget> {
    let target: DecisionCardTarget = { threadId: record.conversationId, channel: record.channel };
    if (record.questionOrigin) return { threadId: record.cardConversationId ?? target.threadId, channel: record.cardChannel ?? target.channel };
    const hidden = new Set<string>();
    const channels = new Map<string, string>([[target.threadId, target.channel]]);
    for (;;) {
      const hop = await this.hop(target.threadId);
      // No job ancestry: a chat the human talks to directly.
      if (!hop || hop.visible) return target;
      hidden.add(target.threadId);
      const parent = hop.parentThreadId;
      if (!parent || hidden.has(parent)) break;
      target = { threadId: parent, channel: hop.parentChannel || target.channel };
      channels.set(parent, target.channel);
    }
    return this.fallback(record, hidden, channels);
  }

  private async hop(threadId: string): Promise<DecisionCardHop | null> {
    return await this.hops.cardHop?.(threadId) ?? null;
  }

  /** Nearest saved ancestor that is proven visible; otherwise the root-most known conversation that is not proven hidden. */
  private async fallback(record: ResolvableRecord, hidden: Set<string>, channels: Map<string, string>): Promise<DecisionCardTarget> {
    // Walked ancestry first (nearest to root), then any saved ancestry the walk did not reach.
    const known = [...new Set([...channels.keys(), ...record.relatedConversationIds ?? []])].filter(Boolean);
    const channelOf = (threadId: string) => channels.get(threadId) || record.channel;
    for (const threadId of known) {
      if (hidden.has(threadId)) continue;
      const hop = await this.hop(threadId);
      if (!hop || hop.visible) return { threadId, channel: channelOf(threadId) };
      hidden.add(threadId);
    }
    const unproven = known.filter(threadId => !hidden.has(threadId));
    const rootMost = unproven.at(-1) ?? known.at(-1) ?? record.conversationId;
    this.warnings.warn(`[DecisionCardTargetResolver] No visible conversation found for a decision in ${ record.conversationId }; placing its card in the root-most known conversation ${ rootMost }.`);
    return { threadId: rootMost, channel: channelOf(rootMost) };
  }
}
