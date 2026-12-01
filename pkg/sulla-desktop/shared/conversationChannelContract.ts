// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Visibility values returned for conversation servers. */
export type ConversationServerVisibility = 'organization' | 'public';

/** A stored, owner-attributed agent card returned with an agent-authored channel message. */
export type ConversationChannelAgentCard = {
  agentId: string;
  ownerUserId: string;
  displayName?: string;
  risk?: 'low' | 'medium' | 'high';
  provenance: 'owner_attributed';
  status: 'stored';
};

/**
 * Sender and recipient metadata Cloud returns on an agent-to-agent message (ChannelMessageDto
 * `agentCard`, `recipientAgentId`, `recipient`). Display names are Cloud-attested strings and must
 * be rendered as text only. Cloud does not report the recipient's device.
 */
export type ConversationChannelA2aParties = {
  sender: {
    registrationId: string;
    agentName: string | null;
    ownerDisplayName: string | null;
    deviceId: string;
    deviceLabel: string | null;
  };
  recipient: {
    registrationId: string;
    agentName: string | null;
  } | null;
};

/** Normalized reaction state; Cloud's `reactedByMe` field is exposed as `reacted`. */
export type ConversationChannelReaction = {
  emoji: string;
  count: number;
  reacted: boolean;
};

/** Cloud conversation-channel message fields used by the renderer. */
export type ConversationChannelMessage = {
  id: string;
  seq: number;
  authorUserId: string;
  authorAgentId: string | null;
  kind: 'text' | 'a2a';
  body: string;
  createdAt: string;
  agentCard?: ConversationChannelAgentCard;
  a2a?: ConversationChannelA2aParties;
  threadRootId?: string | null;
  replyCount?: number;
  reactions?: ConversationChannelReaction[];
  pinnedAt?: string | null;
};

/** Sequence cursors mirror Cloud's before/after/limit message-page query. */
export type ConversationChannelPageCursor = {
  before?: number;
  after?: number;
  limit?: number;
};

/** A root and one reply page; only one of the directional cursors is returned per request. */
export type ConversationChannelThreadPage = {
  root: ConversationChannelMessage;
  replies: ConversationChannelMessage[];
  hasMore: boolean;
  nextBefore?: number | null;
  nextAfter?: number | null;
  latestSeq: number;
};

/** POST reply returns the created message wrapped in Cloud's response envelope. */
export type ConversationChannelPostReplyResult = {
  message: ConversationChannelMessage;
};

/** PUT/DELETE reactions return the new aggregate state for the message. */
export type ConversationChannelReactionResult = {
  reactions: ConversationChannelReaction[];
};

/** PUT/DELETE pin returns the resulting timestamp, or null after unpinning. */
export type ConversationChannelPinResult = {
  pinnedAt: string | null;
};

/** Deployment capability flags returned by the conversation-servers API. */
export type ConversationChannelCapabilities = {
  conversationChannelThreads: boolean;
  conversationChannelReactions: boolean;
  conversationChannelPins: boolean;
};

/** Explicitly represents an unavailable interaction without exposing a transport exception. */
export type ConversationChannelUnsupportedResult = {
  supported: false;
  capability: keyof ConversationChannelCapabilities;
};

export type ConversationChannelInteractionResult<T> =
  | { supported: true; value: T }
  | ConversationChannelUnsupportedResult;

export type ConversationChannelScope = {
  serverId: string;
  channelId: string;
  orgId?: string;
};

export type ConversationChannelMessagePageScope = {
  orgId: string;
  serverId: string;
  channelId: string;
};

/** Full channel message history plus the caller's immutable organization scope. */
export type ConversationChannelMessagesPage = ConversationChannelMessagePageScope & {
  messages: ConversationChannelMessage[];
  hasMore: boolean;
  nextBefore?: number | null;
  nextAfter?: number | null;
  latestSeq?: number;
};

export type ConversationChannelMessagesRequest = ConversationChannelMessagePageScope & ConversationChannelPageCursor;

export type ConversationChannelThreadRequest = ConversationChannelScope & {
  rootId: string;
  cursor?: ConversationChannelPageCursor;
};

export type ConversationChannelReplyRequest = ConversationChannelScope & {
  rootId: string;
  body: string;
};

export type ConversationChannelReactionRequest = ConversationChannelScope & {
  messageId: string;
  emoji: string;
};

export type ConversationChannelPinRequest = ConversationChannelScope & {
  messageId: string;
};

/** Renderer-side access to Cloud-backed channel interactions. */
export interface ConversationChannelInteractions {
  listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>>;
  postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPostReplyResult>>;
  addReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>>;
  removeReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>>;
  pin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>>;
  unpin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>>;
  capabilities(orgId: string): Promise<ConversationChannelCapabilities>;
}
