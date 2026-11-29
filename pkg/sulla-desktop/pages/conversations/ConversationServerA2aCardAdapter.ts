// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelAgentCard, ConversationChannelMessage } from '../../shared/conversationChannelContract';

export type ConversationServerA2aCardStatus = 'Stored' | 'Flagged';

export type ConversationServerA2aCardViewModel = Readonly<{
  agentName: string;
  body: string;
  status: ConversationServerA2aCardStatus;
  attribution: string;
  storageOnlyCaveat: string;
}>;

/**
 * Ported from www-sulladesktop js/cloud/conversations/servers-model.js:120-128 and
 * servers-render.js:134-141 (07533f4); scoped styling follows css/cloud/servers.css.
 */
export class ConversationServerA2aCardAdapter {
  private readonly storageOnlyCaveat = 'Storage only, not delivery or read confirmation';

  adapt(
    serverVisibility: unknown,
    message: ConversationChannelMessage,
    attributedBy: string,
  ): ConversationServerA2aCardViewModel | null {
    if (!this.isSupportedVisibility(serverVisibility) || !message || typeof message !== 'object') return null;

    const card: ConversationChannelAgentCard | undefined = message.agentCard;
    if (!this.isRecord(card)) return null;

    if (
      card.provenance !== 'owner_attributed'
      || card.status !== 'stored'
      || !this.isNonEmptyString(card.agentId)
      || !this.isNonEmptyString(card.ownerUserId)
      || card.ownerUserId !== message.authorUserId
      || card.agentId !== message.authorAgentId
      || typeof message.body !== 'string'
    ) return null;

    return {
      agentName: this.agentName(card, serverVisibility),
      body: message.body,
      status: card.risk === 'medium' ? 'Flagged' : 'Stored',
      attribution: this.attribution(attributedBy),
      storageOnlyCaveat: this.storageOnlyCaveat,
    };
  }

  private isSupportedVisibility(value: unknown): value is 'organization' | 'public' {
    return value === 'organization' || value === 'public';
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
  }

  private agentName(card: Record<string, unknown>, serverVisibility: 'organization' | 'public'): string {
    const displayName = card.displayName;
    if (serverVisibility === 'public' && typeof displayName === 'string' && displayName.trim()) return displayName;
    return `Agent ${String(card.agentId)}`;
  }

  private attribution(value: string): string {
    return typeof value === 'string' && value.trim() ? value : 'Member';
  }
}
