// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  CONVERSATION_SERVER_CATEGORY_LABELS,
  ConversationServerProfileRules,
  type ConversationServerAgentPolicy,
  type ConversationServerCategory,
} from '../../shared/conversationServerProfileContract';
import type { DiscoveryCardTag, DiscoveryServerCard } from './components/ConversationServerDiscovery.types';

export type DiscoveryCardProfile = Pick<DiscoveryServerCard, 'description' | 'onlineCountLabel' | 'category' | 'tags'>;

/**
 * Maps the server-profile part of an untrusted Discover row (description, category, agent policy, public
 * a2a, live online count) to what the approved card draws. A field Cloud did not send, or sent malformed,
 * draws nothing: no placeholder copy, no guessed tag and never a "0 online" for a missing count.
 */
export class DiscoveryCardProfileMapper {
  /** The mockup's tag text for each agent policy. */
  private static readonly AGENT_POLICY_LABELS: Readonly<Record<ConversationServerAgentPolicy, string>> = {
    off:     'Agents: Off',
    mention: 'Agents: When @mentioned',
    free:    'Agents: Freely',
  };

  constructor(
    private readonly rules: ConversationServerProfileRules = new ConversationServerProfileRules(),
    private readonly numbers: Intl.NumberFormat = new Intl.NumberFormat('en-US'),
  ) {}

  map(row: Record<string, unknown>): DiscoveryCardProfile {
    const category = this.rules.isCategory(row.category) ? row.category : null;
    return {
      description:      this.description(row.description),
      onlineCountLabel: this.onlineCountLabel(row.onlineCount),
      category,
      tags:             this.tags(row.agentPolicy, row.a2aEnabled, category),
    };
  }

  private description(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.trim();
    return text && this.rules.descriptionLength(text) <= ConversationServerProfileRules.DESCRIPTION_LIMIT ? text : null;
  }

  /** A present count, including a real 0, is shown; an absent or malformed one is not. */
  private onlineCountLabel(value: unknown): string | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? `${ this.numbers.format(value) } online` : null;
  }

  private tags(agentPolicy: unknown, a2aEnabled: unknown, category: ConversationServerCategory | null): DiscoveryCardTag[] {
    const tags: DiscoveryCardTag[] = [];
    if (this.rules.isAgentPolicy(agentPolicy)) tags.push({ kind: 'agent', label: DiscoveryCardProfileMapper.AGENT_POLICY_LABELS[agentPolicy] });
    if (a2aEnabled === true) tags.push({ kind: 'a2a', label: 'Public a2a' });
    if (category) tags.push({ kind: 'category', label: CONVERSATION_SERVER_CATEGORY_LABELS[category] });
    return tags;
  }
}
