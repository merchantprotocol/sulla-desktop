// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelMessage,
  ConversationChannelMessagesRequest,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../../shared/conversationChannelContract';
import type { ConversationChannelCreateInput } from '../../shared/conversationChannelAdminContract';
import type { ConversationChannelAdminIpcClient } from './ConversationChannelAdminGateway';
import type { ConversationChannelInteractionsGateway, ConversationChannelIpcClient } from './ConversationChannelInteractionsGateway';
import { ConversationChannelMessageNormalizer } from './ConversationChannelMessageNormalizer';
import type {
  ConversationServerChannelMessagePage,
  ConversationServerChannelViewGateway,
} from './ConversationServerChannelViewController';

type LegacyServerChannel = 'conversation-servers:messages' | 'conversation-servers:send-message' | 'conversation-servers:read';
type DesktopServerChannel = Parameters<ConversationChannelIpcClient['invoke']>[0]
  | Parameters<ConversationChannelAdminIpcClient['invoke']>[0]
  | LegacyServerChannel;
type ServerChannelIpc = ConversationChannelIpcClient & ConversationChannelAdminIpcClient & {
  invoke(channel: LegacyServerChannel, input: unknown): Promise<unknown>;
};

type ElectronIpcRenderer = typeof import('@pkg/utils/ipcRenderer').ipcRenderer;

/** Narrows the S1/S5 renderer contracts to Electron's channel-specific typed invoke calls. */
export class DesktopConversationServerIpcClient implements ServerChannelIpc {
  private readonly ipc: ElectronIpcRenderer;

  constructor(ipc: ElectronIpcRenderer) {
    this.ipc = ipc;
  }

  invoke(channel: DesktopServerChannel, input: unknown): Promise<unknown> {
    switch (channel) {
      case 'conversation-servers:thread': return this.ipc.invoke(channel, input as ConversationChannelThreadRequest);
      case 'conversation-servers:reply': return this.ipc.invoke(channel, input as ConversationChannelReplyRequest);
      case 'conversation-servers:add-reaction':
      case 'conversation-servers:remove-reaction': return this.ipc.invoke(channel, input as ConversationChannelReactionRequest);
      case 'conversation-servers:pin':
      case 'conversation-servers:unpin': return this.ipc.invoke(channel, input as ConversationChannelPinRequest);
      case 'conversation-servers:capabilities':
        if (typeof input !== 'string') throw new Error('Organization scope is required for channel capabilities.');
        return this.ipc.invoke(channel, input);
      case 'conversation-servers:messages-full': return this.ipc.invoke(channel, input as ConversationChannelMessagesRequest);
      case 'conversation-servers:create-channel': return this.ipc.invoke(channel, input as ConversationChannelCreateInput);
      case 'conversation-servers:messages': return this.ipc.invoke(channel, input as { serverId: string; channelId: string; before?: number });
      case 'conversation-servers:send-message': {
        const request = input as { serverId: string; channelId: string; body: string; orgId?: string };
        return this.ipc.invoke(channel, request);
      }
      case 'conversation-servers:read': return this.ipc.invoke(channel, input as { serverId: string; channelId: string; seq: number });
      default: throw new Error('Unsupported conversation server IPC channel.');
    }
  }
}

/** Adapts full org pages and the existing public-server message path to one controller gateway. */
export class DesktopConversationServerChannelViewGateway implements ConversationServerChannelViewGateway {
  private readonly ipc: ServerChannelIpc;
  private readonly interactions: ConversationChannelInteractionsGateway;
  private readonly normalizer: ConversationChannelMessageNormalizer;

  constructor(
    ipc: ServerChannelIpc,
    interactions: ConversationChannelInteractionsGateway,
    normalizer: ConversationChannelMessageNormalizer,
    private readonly onRead?: (serverId: string) => void,
  ) {
    this.ipc = ipc;
    this.interactions = interactions;
    this.normalizer = normalizer;
  }

  async messages(input: {
    orgId: string | null;
    serverId: string;
    serverVisibility: 'organization' | 'public';
    channelId: string;
    cursor?: { before?: number; after?: number; limit?: number };
  }): Promise<ConversationServerChannelMessagePage> {
    const cursor = input.cursor ?? { limit: 50 };
    if (input.serverVisibility === 'organization') {
      if (!input.orgId) throw new Error('Select an organization to load this channel.');
      const request: ConversationChannelMessagesRequest = {
        orgId: input.orgId,
        serverId: input.serverId,
        channelId: input.channelId,
        ...cursor,
      };
      return this.interactions.messagesFull(request);
    }

    const response = await this.ipc.invoke('conversation-servers:messages', {
      serverId: input.serverId,
      channelId: input.channelId,
      ...(cursor.before !== undefined ? { before: cursor.before } : {}),
    });
    // The local normalizer uses a sentinel organization only as the required page DTO field;
    // this marker is never sent to IPC or Cloud for a public server.
    const rawPage = this.asObject(response);
    const messages = Array.isArray(rawPage?.messages)
      ? rawPage.messages.map((value) => {
        const message = this.asObject(value);
        return message ? { ...message, authorAgentId: message.authorAgentId ?? null } : value;
      })
      : rawPage?.messages;
    const hasMore = rawPage?.hasMore === true
      || (rawPage?.hasMore !== false && rawPage?.nextBefore !== undefined && rawPage.nextBefore !== null);
    const page = this.normalizer.normalizeMessagesPage({ ...rawPage, messages, hasMore }, {
      orgId: 'public-server',
      serverId: input.serverId,
      channelId: input.channelId,
    });
    return page;
  }

  async sendMessage(input: { orgId: string | null; serverId: string; channelId: string; body: string }): Promise<void> {
    // The main IPC handler accepts only server/channel/body and routes to the legacy client, so it
    // cannot use orgId with the org-verifying interactions client. This endpoint is server/channel
    // scoped in Workers (ChannelMessageService + ConversationServerAccess), and the controller only
    // dispatches when those IDs still match its active selection.
    await this.ipc.invoke('conversation-servers:send-message', {
      serverId: input.serverId,
      channelId: input.channelId,
      body: input.body,
      ...(input.orgId ? { orgId: input.orgId } : {}),
    });
  }

  async markRead(input: { orgId: string | null; serverId: string; channelId: string; seq: number }): Promise<void> {
    const request = {
      serverId: input.serverId,
      channelId: input.channelId,
      seq: input.seq,
      ...(input.orgId ? { orgId: input.orgId } : {}),
    };
    await this.ipc.invoke('conversation-servers:read', request);
    this.onRead?.(input.serverId);
  }

  capabilities(orgId: string): Promise<ConversationChannelCapabilities> {
    return this.interactions.capabilities(orgId);
  }

  listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> {
    return this.interactions.listThread(input);
  }

  postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<{ message: ConversationChannelMessage }>> {
    return this.interactions.postReply(input);
  }

  addReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return this.interactions.addReaction(input);
  }

  removeReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return this.interactions.removeReaction(input);
  }

  pin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return this.interactions.pin(input);
  }

  unpin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return this.interactions.unpin(input);
  }

  private asObject(input: unknown): Record<string, unknown> | undefined {
    return typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
  }
}
