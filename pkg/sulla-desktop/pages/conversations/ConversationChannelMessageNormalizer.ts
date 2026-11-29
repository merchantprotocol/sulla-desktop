// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelA2aParties,
  ConversationChannelAgentCard,
  ConversationChannelCapabilities,
  ConversationChannelMessage,
  ConversationChannelMessagePageScope,
  ConversationChannelPageCursor,
  ConversationChannelMessagesPage,
  ConversationChannelPinResult,
  ConversationChannelReaction,
  ConversationChannelReactionResult,
  ConversationChannelScope,
  ConversationChannelThreadPage,
} from '../../shared/conversationChannelContract';

/** Converts Cloud response payloads into the renderer contract while pinning the caller's org scope. */
export class ConversationChannelMessageNormalizer {
  normalizeMessagesPage(
    input: unknown,
    scope: ConversationChannelMessagePageScope,
    cursor?: ConversationChannelPageCursor | null,
  ): ConversationChannelMessagesPage {
    this.assertMessagePageScope(scope);
    const page = this.asObject(input);
    if (!page || !Array.isArray(page.messages)) throw new Error('Conversation message page response was invalid.');
    const rawMessages = page.messages;
    const messages = rawMessages
      .map((message) => this.normalizeMessage(message, scope))
      .filter((message): message is ConversationChannelMessage => message !== null);
    const hasMore = page?.hasMore === true;
    const explicitCursor = this.optionalSequence(page?.nextBefore);
    const latestSeq = this.optionalSequence(page?.latestSeq);
    return {
      ...scope,
      messages,
      hasMore,
      ...this.pageCursor(messages, hasMore, cursor, explicitCursor),
      ...(latestSeq !== undefined ? { latestSeq } : {}),
    };
  }

  normalizeThreadPage(
    input: unknown,
    scope: ConversationChannelScope,
    expectedRootId?: string,
    cursor?: ConversationChannelPageCursor | null,
  ): ConversationChannelThreadPage {
    this.assertChannelScope(scope);
    const page = this.asObject(input);
    if (!page || !Array.isArray(page.replies)) throw new Error('Conversation thread response was invalid.');
    const root = this.normalizeMessage(page.root, scope);
    if (!root || (expectedRootId !== undefined && root.id !== expectedRootId)) {
      throw new Error('Conversation thread response was invalid.');
    }
    const rawReplies = page.replies;
    const replies = rawReplies
      .map((reply) => this.normalizeMessage(reply, scope))
      .filter((reply): reply is ConversationChannelMessage => reply !== null)
      .filter((reply) => reply.threadRootId === root.id);
    const hasMore = page?.hasMore === true;
    const explicitCursor = this.optionalSequence(page?.nextBefore);
    const latestSeq = this.optionalSequence(page.latestSeq) ?? replies[replies.length - 1]?.seq ?? root.seq;
    return {
      root,
      replies,
      hasMore,
      ...this.pageCursor(replies, hasMore, cursor, explicitCursor),
      latestSeq,
    };
  }

  normalizeMessage(input: unknown, scope?: ConversationChannelScope): ConversationChannelMessage | null {
    const message = this.asObject(input);
    if (!message || !this.nonEmptyString(message.id) || !this.nonEmptyString(message.authorUserId)
      || !Number.isSafeInteger(message.seq) || (message.seq as number) < 0
      || typeof message.body !== 'string' || !this.nonEmptyString(message.createdAt)
      || !['text', 'a2a'].includes(String(message.kind))
      || !(message.authorAgentId === null || this.nonEmptyString(message.authorAgentId))) return null;
    if (scope && (message.serverId !== scope.serverId || message.channelId !== scope.channelId)) return null;

    const normalized: ConversationChannelMessage = {
      id: message.id,
      seq: message.seq as number,
      authorUserId: message.authorUserId,
      authorAgentId: message.authorAgentId as string | null,
      kind: message.kind as ConversationChannelMessage['kind'],
      body: message.body,
      createdAt: message.createdAt,
    };
    const agentCard = this.normalizeAgentCard(message.agentCard, normalized);
    if (agentCard) normalized.agentCard = agentCard;
    const a2a = this.normalizeA2aParties(message, normalized);
    if (a2a) normalized.a2a = a2a;
    if (message.threadRootId === null || this.nonEmptyString(message.threadRootId)) normalized.threadRootId = message.threadRootId as string | null;
    if (Number.isSafeInteger(message.replyCount) && (message.replyCount as number) >= 0) normalized.replyCount = message.replyCount as number;
    if (Array.isArray(message.reactions)) normalized.reactions = message.reactions
      .map((reaction) => this.normalizeReaction(reaction))
      .filter((reaction): reaction is ConversationChannelReaction => reaction !== null);
    if (message.pinnedAt === null || this.nonEmptyString(message.pinnedAt)) normalized.pinnedAt = message.pinnedAt as string | null;
    return normalized;
  }

  normalizeReactionResult(input: unknown): ConversationChannelReactionResult {
    const result = this.asObject(input);
    if (!result || !Array.isArray(result.reactions)) throw new Error('Conversation reaction response was invalid.');
    const reactions = result.reactions;
    return {
      reactions: reactions
        .map((reaction) => this.normalizeReaction(reaction))
        .filter((reaction): reaction is ConversationChannelReaction => reaction !== null),
    };
  }

  normalizePostReplyResult(input: unknown, scope: ConversationChannelScope): { message: ConversationChannelMessage } {
    const result = this.asObject(input);
    const message = this.normalizeMessage(result?.message, scope);
    if (!message) throw new Error('Conversation reply response was invalid.');
    return { message };
  }

  normalizePinResult(input: unknown): ConversationChannelPinResult {
    const result = this.asObject(input);
    const pinnedAt = result?.pinnedAt;
    if (pinnedAt !== null && !this.nonEmptyString(pinnedAt)) {
      throw new Error('Conversation pin response was invalid.');
    }
    return { pinnedAt: pinnedAt as string | null };
  }

  normalizeCapabilities(input: unknown): ConversationChannelCapabilities {
    const capabilities = this.asObject(input);
    return {
      conversationChannelThreads: capabilities?.conversationChannelThreads === true,
      conversationChannelReactions: capabilities?.conversationChannelReactions === true,
      conversationChannelPins: capabilities?.conversationChannelPins === true,
    };
  }

  private normalizeAgentCard(input: unknown, message: ConversationChannelMessage): ConversationChannelAgentCard | undefined {
    const card = this.asObject(input);
    if (!card || card.provenance !== 'owner_attributed' || card.status !== 'stored'
      || !this.nonEmptyString(card.agentId) || !this.nonEmptyString(card.ownerUserId)
      || card.agentId !== message.authorAgentId || card.ownerUserId !== message.authorUserId) return undefined;
    const normalized: ConversationChannelAgentCard = {
      agentId: card.agentId,
      ownerUserId: card.ownerUserId,
      provenance: 'owner_attributed',
      status: 'stored',
    };
    if (this.nonEmptyString(card.displayName)) normalized.displayName = card.displayName;
    if (card.risk === 'low' || card.risk === 'medium' || card.risk === 'high') normalized.risk = card.risk;
    return normalized;
  }

  /**
   * Keeps Cloud's sender card (agent, owner person, device) and recipient agent for agent-authored
   * messages. The sender registration must be the message's authoring agent so a card can never
   * claim another agent's identity; a recipient whose echoed id disagrees loses its display name.
   */
  private normalizeA2aParties(raw: Record<string, unknown>, message: ConversationChannelMessage): ConversationChannelA2aParties | undefined {
    const card = this.asObject(raw.agentCard);
    if (!card || !message.authorAgentId || card.registrationId !== message.authorAgentId
      || !this.nonEmptyString(card.deviceId)) return undefined;
    const agentName = this.displayName(card.displayName);
    const ownerDisplayName = this.displayName(card.ownerDisplayName);
    const deviceLabel = this.displayName(card.deviceLabel);
    if (agentName === undefined || ownerDisplayName === undefined || deviceLabel === undefined) return undefined;
    return {
      sender: { registrationId: message.authorAgentId, agentName, ownerDisplayName, deviceId: card.deviceId, deviceLabel },
      recipient: this.normalizeA2aRecipient(raw),
    };
  }

  private normalizeA2aRecipient(raw: Record<string, unknown>): ConversationChannelA2aParties['recipient'] {
    if (!this.nonEmptyString(raw.recipientAgentId)) return null;
    const recipient = this.asObject(raw.recipient);
    const echoed = recipient && recipient.registrationId === raw.recipientAgentId ? this.displayName(recipient.displayName) : null;
    return { registrationId: raw.recipientAgentId, agentName: echoed ?? null };
  }

  /** Null/blank becomes null; anything that is not a bounded string is malformed (undefined). */
  private displayName(value: unknown): string | null | undefined {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string' || value.length > 256) return undefined;
    return value.trim() ? value.trim() : null;
  }

  private normalizeReaction(input: unknown): ConversationChannelReaction | null {
    const reaction = this.asObject(input);
    const reacted = typeof reaction?.reactedByMe === 'boolean' ? reaction.reactedByMe : reaction?.reacted;
    if (!reaction || !this.nonEmptyString(reaction.emoji) || reaction.emoji.length > 32
      || !Number.isSafeInteger(reaction.count) || (reaction.count as number) < 0 || typeof reacted !== 'boolean') return null;
    return { emoji: reaction.emoji, count: reaction.count as number, reacted };
  }

  private optionalSequence(value: unknown): number | undefined {
    return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
  }

  private pageCursor(
    messages: ConversationChannelMessage[],
    hasMore: boolean,
    cursor?: ConversationChannelPageCursor | null,
    explicitBefore?: number,
  ): { nextBefore?: number | null; nextAfter?: number | null } {
    if (cursor?.after !== undefined) {
      return { nextAfter: hasMore ? messages[messages.length - 1]?.seq ?? null : null };
    }
    return { nextBefore: explicitBefore ?? (hasMore ? messages[0]?.seq ?? null : null) };
  }

  private assertChannelScope(scope: ConversationChannelScope): void {
    if (![scope?.serverId, scope?.channelId].every((value) => this.nonEmptyString(value))) {
      throw new Error('Server and channel are required.');
    }
  }

  private assertMessagePageScope(scope: ConversationChannelMessagePageScope): void {
    if (![scope?.orgId, scope?.serverId, scope?.channelId].every((value) => this.nonEmptyString(value))) {
      throw new Error('Organization, server, and channel are required.');
    }
  }

  private nonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim();
  }

  private asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  }
}
