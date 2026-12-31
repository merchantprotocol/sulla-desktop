// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aInboundEnvelope } from '@pkg/shared/conversationServerA2a';
import type { ConversationServerA2aThreadLedgerRepository } from '@pkg/agent/services/ConversationServerA2aCursorRepository';
import type { InboundMessage } from '@pkg/agent/channels/types';
import { LocalA2aAgentIdentity } from '@pkg/agent/services/LocalA2aAgentIdentity';

export interface SlackThreadLedger {
  getOrCreateLocalThreadId(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string>;
}

/** Adapts a Slack event to the existing durable A2A inbox envelope and thread ledger. */
export class SlackA2aEnvelopeAdapter {
  constructor(
    private readonly threads: Pick<ConversationServerA2aThreadLedgerRepository, 'getOrCreateLocalThreadId'>,
    private readonly identity: LocalA2aAgentIdentity = new LocalA2aAgentIdentity(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(input: {
    message: InboundMessage;
    agentId: string;
    body: string;
    trustLevel: 'directive' | 'information_only';
  }): Promise<A2aInboundEnvelope> {
    const { message } = input;
    const serverId = `slack:${message.workspaceId}`;
    const threadRootId = message.threadKey || message.messageTs;
    const eventId = message.deduplicationKey || message.eventId;
    const localAgentId = this.identity.registrableId(input.agentId);
    const localThreadId = await this.threads.getOrCreateLocalThreadId(serverId, message.conversationId, threadRootId, localAgentId);
    const displayName = message.displayName || message.senderId;
    return {
      cloudMessageId: eventId,
      serverId,
      channelId: message.conversationId,
      threadRootId,
      localThreadId,
      seq: 0,
      body: input.body,
      hopCount: 0,
      sender: {
        registrationId: `slack:${message.senderId}`,
        displayName,
        ownerDisplayName: displayName,
        deviceId: 'slack',
        deviceLabel: null,
      },
      recipientRegistrationId: localAgentId,
      recipientLocalAgentId: localAgentId,
      receivedAt: message.receivedAt ?? this.now().toISOString(),
      authorKind: 'human',
      origin: {
        channel: 'slack',
        workspaceId: message.workspaceId,
        conversationId: message.conversationId,
        threadKey: threadRootId,
        eventId,
        senderId: message.senderId,
        trustLevel: input.trustLevel,
      },
    };
  }
}

