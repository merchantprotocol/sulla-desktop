// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { A2aBodyPolicy, type A2aInboundEnvelope } from '../../shared/conversationServerA2a';
import {
  PermanentConversationServersA2aMessageError,
  type ConversationServersA2aInboundSink,
  type ConversationServersA2aLocalRegistrationLookup,
  type ConversationServersA2aThreadLedgerRepository,
} from './ConversationServersA2aListener';
import { ConversationServersA2aRegistrarNotReadyError } from './ConversationServersA2aOwnDevicePolicy';
import type { ConversationServersHumanRowContext } from './ConversationServersInboundRowClassifier';
import type { ConversationServersHumanThreadRepository } from './ConversationServersHumanThreadRepository';

/** The agent-to-agent hop cap; a human row that somehow carries a hop count at the cap is never dispatched. */
export const HUMAN_MESSAGE_MAX_HOPS = 10;

/** `[A2A] Human message delivered/ignored` lines. Ids only, never the body. */
export class ConversationServersHumanMessageLog {
  constructor(private readonly logger: Pick<Console, 'log'>) {}

  delivered(scope: string, cloudMessageId: string, localAgentId: string): void {
    this.logger.log(`[A2A] Human message delivered (${ scope }, ${ cloudMessageId }, ${ localAgentId })`);
  }

  ignored(reason: string): string {
    this.logger.log(`[A2A] Human message ignored (${ reason })`);
    return reason;
  }

  threadRootIgnored(channelId: string, threadRootId: string): void {
    this.logger.log(`[A2A] Thread root ignored (system author, ${ channelId }/${ threadRootId })`);
  }
}

/** One local agent a human row is handed to. */
export interface ConversationServersHumanDeliveryTarget {
  registrationId: string;
  authorName: string;
  /** DM only: the participant the agent answers. */
  replyRecipientAgentId?: string | null;
}

/**
 * Hands a human row to one local agent: resolves the agent, binds its local thread, persists the reply
 * grant (the agent may answer only in this thread), wraps the text as untrusted content and enqueues it
 * durably. Any non-permanent failure throws so the listener keeps its cursor and retries.
 */
export class ConversationServersHumanMessageDelivery {
  constructor(private readonly dependencies: {
    localRegistrations: ConversationServersA2aLocalRegistrationLookup;
    threads: Pick<ConversationServersA2aThreadLedgerRepository, 'getOrCreateLocalThreadId' | 'rememberLocalThreadParticipant'>;
    humanThreads: Pick<ConversationServersHumanThreadRepository, 'grant'>;
    inboundSink: ConversationServersA2aInboundSink;
    log: ConversationServersHumanMessageLog;
    bodyPolicy?: A2aBodyPolicy;
  }) {}

  /** The local agent id for a registration on this device, or null when it is not on this device. */
  async localAgentFor(registrationId: string): Promise<string | null> {
    const result = await this.dependencies.localRegistrations.lookup(registrationId);
    if (result.status === 'not_ready') throw new ConversationServersA2aRegistrarNotReadyError();
    if (result.status === 'not_mine') return null;
    if (!result.localAgentId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(result.localAgentId)) {
      throw new PermanentConversationServersA2aMessageError('The local recipient registration has no agent mapping.');
    }
    return result.localAgentId;
  }

  /** Why the row must not be dispatched under the hop cap, or null. */
  hopLimitReason(context: ConversationServersHumanRowContext): string | null {
    const hops = context.message.a2aHopCount;
    return Number.isSafeInteger(hops) && Number(hops) >= HUMAN_MESSAGE_MAX_HOPS
      ? `hop limit of ${ HUMAN_MESSAGE_MAX_HOPS } reached`
      : null;
  }

  async deliver(context: ConversationServersHumanRowContext, scope: 'channel' | 'dm', target: ConversationServersHumanDeliveryTarget): Promise<boolean> {
    const localAgentId = await this.localAgentFor(target.registrationId);
    if (!localAgentId) return false;
    const { serverId, channelId, threadRootId, cloudMessageId, message } = context;
    const body = this.body(message.body);
    const localThreadId = await this.dependencies.threads.getOrCreateLocalThreadId(serverId, channelId, threadRootId, localAgentId);
    await this.dependencies.threads.rememberLocalThreadParticipant(serverId, channelId, {
      threadRootId, registrationId: target.registrationId, localAgentId, localThreadId,
    });
    await this.dependencies.humanThreads.grant(serverId, channelId, { threadRootId, localAgentId, registrationId: target.registrationId });
    const authorName = this.singleLine(target.authorName, 'A person in Sulla Conversations');
    const envelope: A2aInboundEnvelope = {
      cloudMessageId,
      serverId,
      channelId,
      threadRootId,
      localThreadId,
      seq: message.seq,
      body,
      hopCount: 1,
      sender: {
        registrationId: `human:${ this.singleLine(message.authorUserId, 'unknown') }`.slice(0, 256),
        displayName: authorName,
        ownerDisplayName: authorName,
        deviceId: 'sulla-conversations',
        deviceLabel: 'Sulla Conversations',
      },
      recipientRegistrationId: target.registrationId,
      recipientLocalAgentId: localAgentId,
      receivedAt: this.receivedAt(message.createdAt),
      authorKind: 'human',
      ...(scope === 'dm' ? { replyRecipientAgentId: target.replyRecipientAgentId ?? null } : {}),
      ...(message.scope ? { scope: message.scope } : {}),
    };
    const result = await this.dependencies.inboundSink.receiveRemoteA2a(envelope);
    if (result !== true && result !== 'queued' && result !== 'delivered' && result !== 'duplicate') {
      throw new Error('Human message was not durably enqueued');
    }
    this.dependencies.log.delivered(scope === 'dm' ? `dm ${ channelId }` : `channel ${ channelId }`, cloudMessageId, localAgentId);
    return true;
  }

  private body(value: unknown): string {
    const validation = (this.dependencies.bodyPolicy ?? new A2aBodyPolicy()).validate(typeof value === 'string' ? value : '');
    if (!validation.ok) throw new PermanentConversationServersA2aMessageError('Human message body was empty or exceeded the 4,000-character limit.');
    return validation.body;
  }

  private receivedAt(value: unknown): string {
    return typeof value === 'string' && value.trim() && value.length <= 64 ? value : new Date().toISOString();
  }

  private singleLine(value: unknown, fallback: string): string {
    const text = typeof value === 'string' ? value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim().slice(0, 200) : '';
    return text || fallback;
  }
}
