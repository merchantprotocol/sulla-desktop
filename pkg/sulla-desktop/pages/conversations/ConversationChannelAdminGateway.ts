// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  CONVERSATION_CHANNEL_KINDS,
  type ConversationChannelCreateInput,
  type ConversationChannelCreated,
} from '../../shared/conversationChannelAdminContract';

type IpcChannel = 'conversation-servers:create-channel';

export interface ConversationChannelAdminIpcClient {
  invoke(channel: IpcChannel, input: unknown): Promise<unknown>;
}

/** Renderer bridge for creating a channel through the authenticated main-process IPC client. */
export class ConversationChannelAdminGateway {
  constructor(private readonly ipc: ConversationChannelAdminIpcClient) {}

  async createChannel(input: ConversationChannelCreateInput): Promise<ConversationChannelCreated> {
    const response = await this.ipc.invoke('conversation-servers:create-channel', input);
    const channel = this.asObject(response);
    const serverId = typeof input?.serverId === 'string' ? input.serverId.trim() : '';
    const name = typeof input?.name === 'string' ? input.name.trim() : '';
    const requestedKind = input?.kind;
    const requestedMemberUserIds = input?.memberUserIds;
    const memberUserIds = Array.isArray(requestedMemberUserIds) ? requestedMemberUserIds : [];
    const createdMemberUserIds = channel?.memberUserIds;
    const validKind = typeof channel?.kind === 'string'
      && (CONVERSATION_CHANNEL_KINDS as readonly string[]).includes(channel.kind);
    if (!channel || typeof channel.id !== 'string' || !channel.id.trim()
      || !serverId || channel.serverId !== serverId || typeof channel.name !== 'string' || !channel.name.trim()
      || !name || !validKind || channel.kind !== requestedKind || channel.private !== (input?.private === true)
      || requestedMemberUserIds !== undefined && !Array.isArray(requestedMemberUserIds)
      || !Array.isArray(createdMemberUserIds) || createdMemberUserIds.some((member) => typeof member !== 'string')
      || new Set(createdMemberUserIds).size !== createdMemberUserIds.length
      || !memberUserIds.every((member) => createdMemberUserIds.includes(member))
      || channel.name !== name) {
      throw new Error('Channel creation response was invalid.');
    }
    return {
      id: channel.id as string,
      serverId,
      name: channel.name as string,
      kind: channel.kind as ConversationChannelCreated['kind'],
      private: channel.private as boolean,
      memberUserIds: [...createdMemberUserIds] as string[],
    };
  }

  private asObject(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  }
}
