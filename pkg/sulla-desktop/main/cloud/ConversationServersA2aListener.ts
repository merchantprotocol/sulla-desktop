// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  A2aInboundEnvelope,
  A2aSender,
  ConversationA2aMessage,
} from '../../shared/conversationServerA2a';
import type {
  ConversationServerA2aCursorState,
  ConversationServerA2aThreadParticipant,
} from '../../agent/services/ConversationServerA2aCursorRepository';
import type { RemoteA2aStopEnvelope } from '../../agent/services/AgentInbox';

/**
 * Lane-local Cloud DTO extension: the shared type describes addressed A2A
 * messages, while the listener also needs thread-root and system stop fields.
 */
export type ConversationServersA2aMessage = Omit<Partial<ConversationA2aMessage>, 'originDeviceId' | 'recipientAgentId'> & {
  id: string;
  seq: number;
  kind: string;
  body: string;
  authorAgentId?: string | null;
  recipientAgentId?: string | null;
  originDeviceId?: string | null;
  threadRootId?: string | null;
  rootMessageId?: string | null;
  maxHops?: number | null;
  createdAt?: string;
}

export interface ConversationServersA2aMessagePage {
  messages: ConversationServersA2aMessage[];
  hasMore: boolean;
  latestSeq: number;
}

export interface ConversationServersA2aMessageSource {
  listAfter(
    serverId: string,
    channelId: string,
    after: number,
    options: { includeReplies: true; limit: 100 },
  ): Promise<ConversationServersA2aMessagePage>;
}

/** Structural match for ConversationServersCloudClient.list() and .channels(). */
export interface ConversationServersA2aChannelSource {
  list(orgId?: string): Promise<Array<{ id: string; visibility?: string }>>;
  channels(serverId: string): Promise<Array<{ id: string; kind: string; private?: boolean }>>;
}

export interface ConversationServersA2aLocalRegistrationLookup {
  isLocalRegistration(registrationId: string): Promise<boolean>;
  localAgentForRegistration(registrationId: string): Promise<string | null | undefined>;
}

export interface ConversationServersA2aCursorRepository {
  load(serverId: string, channelId: string): Promise<ConversationServerA2aCursorState | null>;
  initialize(serverId: string, channelId: string, latestSeq: number): Promise<ConversationServerA2aCursorState>;
  advance(serverId: string, channelId: string, seq: number, cloudMessageId?: string): Promise<ConversationServerA2aCursorState>;
  rememberLocalThreadParticipant(
    serverId: string,
    channelId: string,
    participant: ConversationServerA2aThreadParticipant,
  ): Promise<void>;
  localThreadParticipants(
    serverId: string,
    channelId: string,
    threadRootId: string,
  ): Promise<ConversationServerA2aThreadParticipant[]>;
}

export interface ConversationServersA2aInboundSink {
  receiveRemoteA2a(envelope: A2aInboundEnvelope | RemoteA2aStopEnvelope): Promise<boolean | 'queued' | 'delivered' | 'duplicate'>;
}

export interface ConversationServersA2aListenerDependencies {
  messageSource: ConversationServersA2aMessageSource;
  channelSource: ConversationServersA2aChannelSource;
  localRegistrations: ConversationServersA2aLocalRegistrationLookup;
  deviceId: string;
  cursors: ConversationServersA2aCursorRepository;
  inboundSink: ConversationServersA2aInboundSink;
}

interface ChannelRun {
  dirty: boolean;
  promise: Promise<void>;
}

/** Receives only locally addressed Cloud messages and commits each sequence after durable enqueue. */
export class ConversationServersA2aListener {
  private readonly channelRuns = new Map<string, ChannelRun>();

  constructor(private readonly dependencies: ConversationServersA2aListenerDependencies) {
    if (!dependencies.deviceId.trim()) throw new Error('A2A listener requires this device id');
  }

  async onConnected(): Promise<void> {
    const channels = await this.watchedChannels();
    await Promise.all(channels.map(channel => this.catchUpSerialized(channel.serverId, channel.channelId)));
  }

  async onChannelChanged(channelId: string): Promise<void> {
    if (!channelId) return;
    const channels = (await this.watchedChannels()).filter(channel => channel.channelId === channelId);
    await Promise.all(channels.map(channel => this.catchUpSerialized(channel.serverId, channel.channelId)));
  }

  private async watchedChannels(): Promise<Array<{ serverId: string; channelId: string }>> {
    const servers = await this.dependencies.channelSource.list();
    const channelsByServer = await Promise.all(servers
      .filter(server => server.visibility !== 'public')
      .map(async server => ({
        serverId: server.id,
        channels: await this.dependencies.channelSource.channels(server.id),
      })));
    const unique = new Map<string, { serverId: string; channelId: string }>();
    for (const server of channelsByServer) {
      for (const channel of server.channels) {
        if (channel.kind !== 'a2a') continue;
        const key = server.serverId + '\u0000' + channel.id;
        unique.set(key, { serverId: server.serverId, channelId: channel.id });
      }
    }
    return [...unique.values()];
  }

  private catchUpSerialized(serverId: string, channelId: string): Promise<void> {
    const key = serverId + '\u0000' + channelId;
    const existing = this.channelRuns.get(key);
    if (existing) {
      existing.dirty = true;
      return existing.promise;
    }
    const run: ChannelRun = { dirty: false, promise: Promise.resolve() };
    run.promise = Promise.resolve().then(async() => {
      do {
        run.dirty = false;
        await this.catchUpChannel(serverId, channelId);
      } while (run.dirty);
    }).finally(() => {
      if (this.channelRuns.get(key) === run) this.channelRuns.delete(key);
    });
    this.channelRuns.set(key, run);
    return run.promise;
  }

  private async catchUpChannel(serverId: string, channelId: string): Promise<void> {
    let cursor = await this.dependencies.cursors.load(serverId, channelId);
    if (!cursor) {
      const latest = await this.dependencies.messageSource.listAfter(serverId, channelId, 0, { includeReplies: true, limit: 100 });
      this.assertLatestSeq(latest.latestSeq);
      await this.dependencies.cursors.initialize(serverId, channelId, latest.latestSeq);
      return;
    }

    while (true) {
      const page = await this.dependencies.messageSource.listAfter(
        serverId,
        channelId,
        cursor.lastProcessedSeq,
        { includeReplies: true, limit: 100 },
      );
      this.assertLatestSeq(page.latestSeq);
      if (!Array.isArray(page.messages)) throw new Error('Invalid A2A Cloud message page');
      if (!page.messages.length) {
        if (page.hasMore) throw new Error('A2A Cloud page made no progress while reporting more messages');
        return;
      }

      const beforePageSeq = cursor.lastProcessedSeq;
      const messages = [...page.messages].sort((left, right) => left.seq - right.seq);
      for (const message of messages) {
        if (!Number.isSafeInteger(message.seq) || message.seq < 0 || !message.id) {
          throw new Error('Invalid A2A Cloud message identity or sequence');
        }
        if (message.seq <= cursor.lastProcessedSeq) continue;
        if (cursor.processedCloudMessageIds.includes(message.id)) {
          cursor = await this.dependencies.cursors.advance(serverId, channelId, message.seq, message.id);
          continue;
        }
        await this.processMessage(serverId, channelId, message);
        cursor = await this.dependencies.cursors.advance(serverId, channelId, message.seq, message.id);
      }

      if (!page.hasMore) return;
      if (cursor.lastProcessedSeq <= beforePageSeq) {
        throw new Error('A2A Cloud page made no sequence progress while reporting more messages');
      }
    }
  }

  private async processMessage(
    serverId: string,
    channelId: string,
    message: ConversationServersA2aMessage,
  ): Promise<void> {
    if (message.kind !== 'a2a' && message.kind !== 'system') return;
    const threadRootId = this.threadRootId(message);
    const cloudStopNotice = message.kind === 'system' && this.isHopLimitStop(message);
    // A Cloud-generated stop is not an echo of the device's A2A body; keep the stop visible.
    if (message.originDeviceId === this.dependencies.deviceId && !cloudStopNotice) {
      if (message.kind === 'a2a' && message.authorAgentId) {
        const localAgentId = await this.dependencies.localRegistrations.localAgentForRegistration(message.authorAgentId);
        if (localAgentId) {
          await this.rememberParticipant(serverId, channelId, threadRootId, message.authorAgentId, localAgentId);
        }
      }
      return;
    }

    if (message.kind === 'a2a') {
      await this.processAddressedMessage(serverId, channelId, threadRootId, message);
      return;
    }
    if (cloudStopNotice) await this.processStopNotice(serverId, channelId, threadRootId, message);
  }

  private async processAddressedMessage(
    serverId: string,
    channelId: string,
    threadRootId: string,
    message: ConversationServersA2aMessage,
  ): Promise<void> {
    const recipientRegistrationId = String(message.recipientAgentId || '');
    if (!recipientRegistrationId || !await this.dependencies.localRegistrations.isLocalRegistration(recipientRegistrationId)) return;
    const recipientLocalAgentId = await this.dependencies.localRegistrations.localAgentForRegistration(recipientRegistrationId);
    if (!recipientLocalAgentId) throw new Error('Local A2A registration has no local agent mapping');
    const sender = this.sender(message);
    await this.rememberParticipant(serverId, channelId, threadRootId, recipientRegistrationId, recipientLocalAgentId);
    const envelope: A2aInboundEnvelope = {
      cloudMessageId: message.id,
      serverId,
      channelId,
      threadRootId,
      seq: message.seq,
      body: message.body,
      hopCount: Number(message.a2aHopCount ?? 1),
      sender,
      recipientRegistrationId,
      recipientLocalAgentId,
      receivedAt: String(message.createdAt || new Date().toISOString()),
    };
    const result = await this.dependencies.inboundSink.receiveRemoteA2a(envelope);
    this.assertEnqueued(result);
  }

  private async processStopNotice(
    serverId: string,
    channelId: string,
    threadRootId: string,
    message: ConversationServersA2aMessage,
  ): Promise<void> {
    const participants = await this.dependencies.cursors.localThreadParticipants(serverId, channelId, threadRootId);
    let localParticipant: ConversationServerA2aThreadParticipant | undefined;
    for (const candidate of participants) {
      if (!await this.dependencies.localRegistrations.isLocalRegistration(candidate.registrationId)) continue;
      const localAgentId = await this.dependencies.localRegistrations.localAgentForRegistration(candidate.registrationId);
      if (localAgentId) {
        localParticipant = { ...candidate, localAgentId };
        break;
      }
    }
    if (!localParticipant) return;
    const maxHops = this.maxHops(message);
    if (!maxHops) throw new Error('Hop-limit stop notice has no valid maximum hop count');
    const notice: RemoteA2aStopEnvelope = {
      serverId,
      channelId,
      threadRootId,
      maxHops,
      cloudMessageId: message.id,
      localAgentId: localParticipant.localAgentId,
    };
    const result = await this.dependencies.inboundSink.receiveRemoteA2a(notice);
    this.assertEnqueued(result);
  }

  private async rememberParticipant(
    serverId: string,
    channelId: string,
    threadRootId: string,
    registrationId: string,
    localAgentId: string,
  ): Promise<void> {
    await this.dependencies.cursors.rememberLocalThreadParticipant(serverId, channelId, {
      threadRootId,
      registrationId,
      localAgentId,
    });
  }

  private sender(message: ConversationServersA2aMessage): A2aSender {
    const sender = message.sender;
    if (!sender || !sender.registrationId || !sender.displayName || !sender.ownerDisplayName || !sender.deviceId) {
      throw new Error('Addressed A2A message is missing trusted sender metadata');
    }
    return {
      registrationId: sender.registrationId,
      displayName: sender.displayName,
      ownerDisplayName: sender.ownerDisplayName,
      deviceId: sender.deviceId,
      deviceLabel: sender.deviceLabel ?? null,
    };
  }

  private threadRootId(message: ConversationServersA2aMessage): string {
    return String(message.threadRootId || message.rootMessageId || message.id);
  }

  private isHopLimitStop(message: ConversationServersA2aMessage): boolean {
    return message.kind === 'system' && /hop limit/i.test(message.body);
  }

  private maxHops(message: ConversationServersA2aMessage): number | undefined {
    const explicit = Number(message.maxHops);
    if (Number.isSafeInteger(explicit) && explicit > 0) return explicit;
    const match = /hop limit of\s+(\d+)/i.exec(message.body);
    const parsed = match ? Number(match[1]) : NaN;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  private assertLatestSeq(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid latest A2A sequence');
  }

  private assertEnqueued(result: unknown): void {
    if (result !== true && result !== 'queued' && result !== 'delivered' && result !== 'duplicate') {
      throw new Error('Remote A2A message was not durably enqueued');
    }
  }
}
