// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelPostReplyResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../../shared/conversationChannelContract';
import type { ConversationServerChannelMessagePage, ConversationServerChannelViewGateway } from './ConversationServerChannelViewController';

type MessagesInput = Parameters<ConversationServerChannelViewGateway['messages']>[0];

/**
 * Tells "you haven't joined this public server" apart from a real history failure. Cloud answers a
 * non-member's public channel read with 403/404 (membership is required to subscribe); the channel
 * controller would show that as a generic error, so this records it before passing the failure on.
 */
export class ConversationMembershipGateway implements ConversationServerChannelViewGateway {
  private readonly joinRequired = new Set<string>();

  constructor(private readonly inner: ConversationServerChannelViewGateway) {}

  /** True after the last read of this public channel was refused for missing membership. */
  requiresMembership(serverId: string, channelId: string): boolean {
    return this.joinRequired.has(this.key(serverId, channelId));
  }

  async messages(input: MessagesInput): Promise<ConversationServerChannelMessagePage> {
    const key = this.key(input.serverId, input.channelId);
    try {
      const page = await this.inner.messages(input);
      this.joinRequired.delete(key);
      return page;
    } catch (cause) {
      if (input.serverVisibility === 'public' && this.isMembershipRefusal(cause)) this.joinRequired.add(key);
      else this.joinRequired.delete(key);
      throw cause;
    }
  }

  sendMessage(input: { orgId: string | null; serverId: string; channelId: string; body: string }): Promise<void> { return this.inner.sendMessage(input); }
  markRead(input: { orgId: string | null; serverId: string; channelId: string; seq: number }): Promise<void> { return this.inner.markRead(input); }
  listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> { return this.inner.listThread(input); }
  postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPostReplyResult>> { return this.inner.postReply(input); }
  addReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> { return this.inner.addReaction(input); }
  removeReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> { return this.inner.removeReaction(input); }
  pin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> { return this.inner.pin(input); }
  unpin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> { return this.inner.unpin(input); }
  capabilities(orgId: string): Promise<ConversationChannelCapabilities> { return this.inner.capabilities(orgId); }

  private isMembershipRefusal(cause: unknown): boolean {
    const message = cause instanceof Error ? cause.message : String(cause ?? '');
    return /\((403|404)\)/u.test(message);
  }

  private key(serverId: string, channelId: string): string { return JSON.stringify([serverId, channelId]); }
}
