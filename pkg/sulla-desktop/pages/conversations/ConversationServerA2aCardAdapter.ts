// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelAgentCard, ConversationChannelMessage } from '../../shared/conversationChannelContract';

export type ConversationServerA2aCardStatus = 'Stored' | 'Flagged';

/** One end of an agent-to-agent card: the agent, the person it acts for, and the device it runs on. */
export type ConversationServerA2aCardEndpoint = Readonly<{
  agent: string;
  person: string | null;
  device: string | null;
}>;

export type ConversationServerA2aCardViewModel = Readonly<{
  agentName: string;
  body: string;
  status: ConversationServerA2aCardStatus;
  attribution: string;
  storageOnlyCaveat: string;
  /** Present only when Cloud returned sender metadata for the message. */
  sender?: ConversationServerA2aCardEndpoint;
  /** Present only when Cloud named a recipient agent. Cloud never reports the recipient device. */
  recipient?: ConversationServerA2aCardEndpoint | null;
  /** Short, display-only message reference; the full id stays on the message. */
  messageRef?: string;
}>;

/**
 * Builds the approved agent-to-agent card (sender person + agent + device, then recipient agent)
 * from stored, attributed messages only. Status is storage state; it is never a delivery receipt.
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
    if (!this.isRecord(card)) return this.adaptCloudParties(message, attributedBy);

    if (
      card.provenance !== 'owner_attributed'
      || card.status !== 'stored'
      || !this.isNonEmptyString(card.agentId)
      || !this.isNonEmptyString(card.ownerUserId)
      || card.ownerUserId !== message.authorUserId
      || card.agentId !== message.authorAgentId
      || typeof message.body !== 'string'
    ) return this.adaptCloudParties(message, attributedBy);

    return {
      agentName: this.agentName(card, serverVisibility),
      body: message.body,
      status: card.risk === 'medium' ? 'Flagged' : 'Stored',
      attribution: this.attribution(attributedBy),
      storageOnlyCaveat: this.storageOnlyCaveat,
    };
  }

  /**
   * Cloud's own ChannelMessageDto card: sender agent, owner person and device, plus recipient agent.
   * The normalizer has already pinned the sender registration to the message's authoring agent.
   */
  private adaptCloudParties(message: ConversationChannelMessage, attributedBy: string): ConversationServerA2aCardViewModel | null {
    const parties = message.a2a;
    if (!this.isRecord(parties) || !this.isRecord(parties.sender) || typeof message.body !== 'string'
      || !this.isNonEmptyString(message.authorAgentId) || parties.sender.registrationId !== message.authorAgentId) return null;
    const sender = parties.sender;
    const agentName = this.text(sender.agentName) ?? 'Unknown agent';
    const recipient = parties.recipient && this.isNonEmptyString(parties.recipient.registrationId)
      ? { agent: this.text(parties.recipient.agentName) ?? 'Unknown agent', person: null, device: null }
      : null;
    return {
      agentName,
      body: message.body,
      status: 'Stored',
      attribution: this.attribution(this.text(sender.ownerDisplayName) ?? attributedBy),
      storageOnlyCaveat: this.storageOnlyCaveat,
      sender: { agent: agentName, person: this.text(sender.ownerDisplayName), device: this.device(sender.deviceLabel, sender.deviceId) },
      recipient,
      messageRef: this.messageRef(message.id),
    };
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  /** A device label when the owner named the device, otherwise a shortened device id. */
  private device(label: unknown, deviceId: unknown): string | null {
    const named = this.text(label);
    if (named) return named;
    const id = this.text(deviceId);
    if (!id) return null;
    return id.length > 8 ? `${id.slice(0, 8)}…` : id;
  }

  private messageRef(id: unknown): string | undefined {
    const value = this.text(id);
    if (!value) return undefined;
    return value.length > 12 ? `${value.slice(0, 8)}…` : value;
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
