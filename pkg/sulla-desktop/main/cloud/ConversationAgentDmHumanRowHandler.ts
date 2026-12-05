// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDmParticipant, AgentDmSummary } from '../../shared/conversationServerA2a';
import type { ConversationServersA2aMessage } from './ConversationServersA2aListener';
import type { ConversationServersHumanRowContext, ConversationServersHumanRowHandler } from './ConversationServersInboundRowClassifier';
import type { ConversationServersHumanMessageDelivery, ConversationServersHumanMessageLog } from './ConversationServersHumanMessageDelivery';
import type { ConversationServersHumanThreadRepository } from './ConversationServersHumanThreadRepository';

/** The two participants of each listed agent DM, refreshed on every DM listing. */
export class ConversationAgentDmParticipantDirectory {
  private participantsByDm = new Map<string, AgentDmParticipant[]>();

  remember(dms: readonly AgentDmSummary[]): void {
    const next = new Map<string, AgentDmParticipant[]>();
    for (const dm of dms) next.set(dm.dmId, Array.isArray(dm.agents) ? [...dm.agents] : []);
    this.participantsByDm = next;
  }

  participants(dmId: string): AgentDmParticipant[] {
    return this.participantsByDm.get(dmId) ?? [];
  }
}

/**
 * (a) A person's message in an agent DM reaches its recipient when that registration is on this device.
 * Agent rows in a human-rooted DM thread are display-only (the listener asks `isHumanRootedThread`).
 */
export class ConversationAgentDmHumanRowHandler implements ConversationServersHumanRowHandler {
  constructor(private readonly dependencies: {
    participants: Pick<ConversationAgentDmParticipantDirectory, 'participants'>;
    humanThreads: Pick<ConversationServersHumanThreadRepository, 'rememberHumanRoot' | 'isHumanRoot'>;
    delivery: ConversationServersHumanMessageDelivery;
    log: ConversationServersHumanMessageLog;
  }) {}

  async handle(context: ConversationServersHumanRowContext): Promise<string | null> {
    const { serverId, channelId: dmId, message, threadRootId } = context;
    const log = this.dependencies.log;
    if (!message.threadRootId) await this.dependencies.humanThreads.rememberHumanRoot(serverId, dmId, threadRootId);
    const hopLimit = this.dependencies.delivery.hopLimitReason(context);
    if (hopLimit) return log.ignored(hopLimit);
    const recipient = typeof message.recipientAgentId === 'string' ? message.recipientAgentId.trim() : '';
    if (!recipient) return log.ignored('human DM row names no recipient agent');
    if (!await this.dependencies.delivery.localAgentFor(recipient)) return log.ignored(`recipient ${ recipient } is not on this device`);

    const participants = this.dependencies.participants.participants(dmId);
    const author = participants.find(participant => participant.ownerUserId === message.authorUserId);
    const counterpart = participants.find(participant => participant.registrationId !== recipient);
    await this.dependencies.delivery.deliver(context, 'dm', {
      registrationId: recipient,
      authorName: this.authorName(message, author),
      replyRecipientAgentId: counterpart?.registrationId ?? null,
    });
    return null;
  }

  async isHumanRootedThread(serverId: string, dmId: string, threadRootId: string): Promise<boolean> {
    return this.dependencies.humanThreads.isHumanRoot(serverId, dmId, threadRootId);
  }

  /** DM replies to a human come through Cloud's own thread rule; agent roots need no bookkeeping here. */
  async observeAgentRoot(): Promise<void> {}

  private authorName(message: ConversationServersA2aMessage, author?: AgentDmParticipant): string {
    if (typeof message.authorDisplayName === 'string' && message.authorDisplayName.trim()) return message.authorDisplayName;
    return author?.ownerDisplayName || `Conversations member ${ message.authorUserId }`;
  }
}
