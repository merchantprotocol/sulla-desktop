// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersA2aMessage } from './ConversationServersA2aListener';
import type { ConversationServersHumanRowContext, ConversationServersHumanRowHandler } from './ConversationServersInboundRowClassifier';
import type { ConversationServersHumanMessageDelivery, ConversationServersHumanMessageLog } from './ConversationServersHumanMessageDelivery';
import type { ConversationServersHumanThreadRepository } from './ConversationServersHumanThreadRepository';
import { ConversationServersMentionMatcher, type ConversationServersMentionCandidate } from './ConversationServersMentionMatcher';
import { ConversationServersInboundRowClassifier } from './ConversationServersInboundRowClassifier';

/** Every registration a person in this channel could mean by an @mention. */
export interface ConversationServersMentionRoster {
  candidates(serverId: string, channelId: string, orgId: string | null): Promise<ConversationServersMentionCandidate[]>;
}

/**
 * This device's registrations in the org (or across its orgs in a joined public server) plus, when
 * Cloud lists them, the channel's agents on other devices; so ambiguous names never wake ours.
 */
export class ConversationServersChannelMentionRoster implements ConversationServersMentionRoster {
  constructor(
    private readonly local: {
      registrationsInOrg(orgId: string): ReadonlyArray<{ registrationId: string; localAgentId: string; displayName: string }>;
      registrationsAcrossOrgs?(): ReadonlyArray<{ registrationId: string; localAgentId: string; displayName: string }>;
    },
    private readonly cloud: { listChannelAgents(serverId: string, channelId: string): Promise<ReadonlyArray<{ registrationId: string; localAgentId: string; displayName: string }>> },
  ) {}

  async candidates(serverId: string, channelId: string, orgId: string | null): Promise<ConversationServersMentionCandidate[]> {
    const byId = new Map<string, ConversationServersMentionCandidate>();
    const registrations = orgId
      ? this.local.registrationsInOrg(orgId)
      : [...new Map((this.local.registrationsAcrossOrgs?.() ?? []).map(registration => [registration.localAgentId, registration] as const)).values()];
    for (const registration of registrations) {
      byId.set(registration.registrationId, { registrationId: registration.registrationId, handle: registration.localAgentId, displayName: registration.displayName });
    }
    // A partial (local-only) roster can turn an ambiguous mention into a local dispatch.
    // Let Cloud errors propagate so the listener keeps its cursor and retries with a full roster.
    const remote = await this.cloud.listChannelAgents(serverId, channelId);
    if (!Array.isArray(remote)) throw new Error('Cloud returned an invalid channel-agent roster');
    for (const agent of remote) {
      if (agent?.registrationId && !byId.has(agent.registrationId)) {
        byId.set(agent.registrationId, { registrationId: agent.registrationId, handle: agent.localAgentId ?? null, displayName: agent.displayName ?? null });
      }
    }
    return [...byId.values()];
  }
}

/**
 * (b) A person's text in a watched channel reaches a local agent when it @mentions that agent
 * unambiguously, or when it replies in a thread whose root that local agent authored.
 */
export class ConversationServersHumanChannelRowHandler implements ConversationServersHumanRowHandler {
  private readonly rowClassifier = new ConversationServersInboundRowClassifier();

  constructor(private readonly dependencies: {
    roster: ConversationServersMentionRoster;
    humanThreads: Pick<ConversationServersHumanThreadRepository,
      'rememberHumanRoot' | 'isHumanRoot' | 'rememberAgentRoot' | 'agentRootAuthor' | 'rememberNonDispatchingRoot' | 'isNonDispatchingRoot'>;
    delivery: ConversationServersHumanMessageDelivery;
    log: ConversationServersHumanMessageLog;
    matcher?: ConversationServersMentionMatcher;
  }) {}

  async handle(context: ConversationServersHumanRowContext): Promise<string | null> {
    const { serverId, channelId, orgId, message, threadRootId } = context;
    const log = this.dependencies.log;
    if (!message.threadRootId) await this.dependencies.humanThreads.rememberHumanRoot(serverId, channelId, threadRootId);
    const hopLimit = this.dependencies.delivery.hopLimitReason(context);
    if (hopLimit) return log.ignored(hopLimit);

    const targets = await this.targets(context, orgId);
    if (typeof targets === 'string') return log.ignored(targets);
    let delivered = 0;
    for (const registrationId of targets) {
      if (await this.dependencies.delivery.deliver(context, 'channel', { registrationId, authorName: this.authorName(message) })) delivered += 1;
    }
    return delivered ? null : log.ignored('no mentioned agent is on this device');
  }

  async isHumanRootedThread(serverId: string, channelId: string, threadRootId: string): Promise<boolean> {
    return this.dependencies.humanThreads.isHumanRoot(serverId, channelId, threadRootId);
  }

  async hasKnownThreadRoot(serverId: string, channelId: string, threadRootId: string): Promise<boolean> {
    return await this.dependencies.humanThreads.isHumanRoot(serverId, channelId, threadRootId) ||
      !!await this.dependencies.humanThreads.agentRootAuthor(serverId, channelId, threadRootId) ||
      await this.dependencies.humanThreads.isNonDispatchingRoot(serverId, channelId, threadRootId);
  }

  async isNonDispatchingThreadRoot(serverId: string, channelId: string, threadRootId: string): Promise<boolean> {
    return this.dependencies.humanThreads.isNonDispatchingRoot(serverId, channelId, threadRootId);
  }

  async observeThreadRoot(serverId: string, channelId: string, threadRootId: string, message: ConversationServersA2aMessage): Promise<void> {
    if (message.id !== threadRootId) throw new Error('Cloud returned a mismatched conversation thread root');
    const kind = this.rowClassifier.classify(message);
    if (kind === 'human') {
      await this.dependencies.humanThreads.rememberHumanRoot(serverId, channelId, threadRootId);
      return;
    }
    if ((kind === 'a2a' || kind === 'agent_text') && message.authorAgentId) {
      await this.dependencies.humanThreads.rememberAgentRoot(serverId, channelId, threadRootId, message.authorAgentId);
      return;
    }
    const newlyIgnored = await this.dependencies.humanThreads.rememberNonDispatchingRoot(serverId, channelId, threadRootId);
    if (newlyIgnored) this.dependencies.log.threadRootIgnored(channelId, threadRootId);
  }

  async observeAgentRoot(serverId: string, channelId: string, message: ConversationServersA2aMessage): Promise<void> {
    if (message.threadRootId || !message.authorAgentId || typeof message.id !== 'string' || !message.id) return;
    await this.dependencies.humanThreads.rememberAgentRoot(serverId, channelId, message.id, message.authorAgentId);
  }

  /** Registrations to hand the row to, or why nobody on this device should get it. */
  private async targets(context: ConversationServersHumanRowContext, orgId: string | null): Promise<string[] | string> {
    const { serverId, channelId, message } = context;
    const candidates = await this.dependencies.roster.candidates(serverId, channelId, orgId);
    const mention = (this.dependencies.matcher ?? new ConversationServersMentionMatcher()).match(message.body, candidates);
    if (mention.kind === 'ambiguous') return `ambiguous mention @${ mention.name }`;
    if (mention.kind === 'matched') {
      const local: string[] = [];
      for (const registrationId of mention.registrationIds) {
        if (await this.dependencies.delivery.localAgentFor(registrationId)) local.push(registrationId);
      }
      return local.length ? local : 'mentions only agents on other devices';
    }
    if (message.threadRootId) {
      const author = await this.dependencies.humanThreads.agentRootAuthor(serverId, channelId, message.threadRootId);
      if (author && await this.dependencies.delivery.localAgentFor(author)) return [author];
    }
    return 'no unambiguous mention of a local agent and not a reply in a local agent\'s thread';
  }

  private authorName(message: ConversationServersA2aMessage): string {
    return typeof message.authorDisplayName === 'string' && message.authorDisplayName.trim()
      ? message.authorDisplayName
      : `Conversations member ${ message.authorUserId }`;
  }
}
