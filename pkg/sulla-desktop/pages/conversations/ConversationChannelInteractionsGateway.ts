// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelInteractions,
  ConversationChannelMessagesPage,
  ConversationChannelMessagesRequest,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelPostReplyResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
  ConversationChannelUnsupportedResult,
} from '../../shared/conversationChannelContract';
import { ConversationChannelMessageNormalizer } from './ConversationChannelMessageNormalizer';

type IpcChannel = 'conversation-servers:thread' | 'conversation-servers:reply' | 'conversation-servers:add-reaction'
  | 'conversation-servers:remove-reaction' | 'conversation-servers:pin' | 'conversation-servers:unpin'
  | 'conversation-servers:capabilities' | 'conversation-servers:messages-full';

export interface ConversationChannelIpcClient {
  invoke(channel: IpcChannel, input: unknown): Promise<unknown>;
}

/** Implements renderer interactions using the existing authenticated main-process IPC bridge. */
export class ConversationChannelInteractionsGateway implements ConversationChannelInteractions {
  constructor(
    private readonly ipc: ConversationChannelIpcClient,
    private readonly normalizer: ConversationChannelMessageNormalizer,
  ) {}

  listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> {
    return this.interaction('conversation-servers:thread', input, (value) => this.normalizer.normalizeThreadPage(value, input, input.rootId, input.cursor));
  }

  postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPostReplyResult>> {
    return this.interaction('conversation-servers:reply', input, (value) => this.normalizer.normalizePostReplyResult(value, input));
  }

  addReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return this.interaction('conversation-servers:add-reaction', input, (value) => this.normalizer.normalizeReactionResult(value));
  }

  removeReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return this.interaction('conversation-servers:remove-reaction', input, (value) => this.normalizer.normalizeReactionResult(value));
  }

  pin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return this.interaction('conversation-servers:pin', input, (value) => this.normalizer.normalizePinResult(value));
  }

  unpin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return this.interaction('conversation-servers:unpin', input, (value) => this.normalizer.normalizePinResult(value));
  }

  async capabilities(orgId: string): Promise<ConversationChannelCapabilities> {
    return this.normalizer.normalizeCapabilities(await this.ipc.invoke('conversation-servers:capabilities', orgId));
  }

  async messagesFull(input: ConversationChannelMessagesRequest): Promise<ConversationChannelMessagesPage> {
    const result = await this.ipc.invoke('conversation-servers:messages-full', input);
    return this.normalizer.normalizeMessagesPage(result, input, input);
  }

  private async interaction<T>(
    channel: IpcChannel,
    input: unknown,
    normalize: (value: unknown) => T,
  ): Promise<ConversationChannelInteractionResult<T>> {
    const result = this.asObject(await this.ipc.invoke(channel, input));
    if (result?.supported === false) return this.unsupported(result);
    if (result?.supported !== true) throw new Error('Conversation channel interaction response was invalid.');
    return { supported: true, value: normalize(result.value) };
  }

  private unsupported(result: Record<string, unknown>): ConversationChannelUnsupportedResult {
    const capability = result.capability;
    if (capability !== 'conversationChannelThreads' && capability !== 'conversationChannelReactions'
      && capability !== 'conversationChannelPins') {
      throw new Error('Conversation channel capability response was invalid.');
    }
    return { supported: false, capability };
  }

  private asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  }
}
