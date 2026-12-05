// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationAgentDmEntry } from '../../shared/conversationAgentDmViewContract';
import type { ConversationChannelMessage } from '../../shared/conversationChannelContract';
import type { AgentDmParticipant, ConversationA2aMessage } from '../../shared/conversationServerA2a';
import type { ConversationAgentDmGroup } from './ConversationAgentDmGrouper';
import { ConversationChannelMessagePresentation } from './ConversationChannelMessagePresentation';
import type { ConversationServerA2aCardEndpoint } from './ConversationServerA2aCardAdapter';
import { ConversationAvatarToner, ConversationDayLabeler, type ConversationTimelineItem } from './ConversationTimelineItems';
import type { ConversationChannelPaneProps } from './components/ConversationChannelPane.types';
import type { ConversationChannelSidebarAgentDmViewModel } from './components/ConversationChannelSidebar.types';
import type { ConversationAgentDmGroupViewModel } from './components/ConversationDmSidebar.types';

/** The open agent DM's inputs that don't live in the DM itself. */
export interface ConversationAgentDmPaneContext {
  loading: boolean;
  error: string | null;
  /** Older messages exist below the loaded window; the timeline shows "Load older messages". */
  hasOlder: boolean;
  loadingOlder: boolean;
  /** The signed-in user; only used to mark their own rows and to label "acts for you". */
  viewerUserId?: string | null;
  /** The human composer (contract part a). Absent or canSend false: the read-along locked line. */
  composer?: ConversationAgentDmComposerContext;
}

/** The open agent DM's composer state, decided by the store and its policy. */
export interface ConversationAgentDmComposerContext {
  canSend: boolean;
  draft: string;
  sending: boolean;
  sendError: string | null;
  /** Display name of the participant a send goes to. */
  recipientName: string | null;
}

/**
 * Maps grouped agent DMs into the approved components: `.dmrow`s under one `.cat` per org/server in the
 * DM sidebar, the server sidebar's "Agent messages" rows, and a channel pane of A2A cards plus the
 * owners' own rows. The pane reuses the channel composer; it stays locked for people who own neither agent.
 */
export class ConversationAgentDmViewBuilder {
  private readonly storageOnlyCaveat = 'Storage only, not delivery or read confirmation';
  private readonly readAlong = 'Only these two agents post here. You can read along.';

  constructor(
    private readonly presentation: ConversationChannelMessagePresentation = new ConversationChannelMessagePresentation(),
    private readonly days: ConversationDayLabeler = new ConversationDayLabeler(),
    private readonly toner: ConversationAvatarToner = new ConversationAvatarToner(),
  ) {}

  sidebarGroups(groups: readonly ConversationAgentDmGroup[]): ConversationAgentDmGroupViewModel[] {
    return groups.map(group => ({
      key: group.key,
      name: group.name,
      scopeType: group.scopeType,
      rows: group.dms.map(dm => ({
        id: dm.dmId,
        name: this.title(dm),
        initials: this.initials(dm.agents[0]?.displayName ?? 'Agent'),
        preview: this.owners(dm),
        avatarTone: 'd' as const,
        contextInitials: this.initials(group.name),
        contextName: group.name,
      })),
    }));
  }

  /** DMs that came through one server, for that server's channel sidebar. */
  serverRows(groups: readonly ConversationAgentDmGroup[], serverId: string): ConversationChannelSidebarAgentDmViewModel[] {
    const group = groups.find(candidate => candidate.scopeType === 'server' && candidate.scopeId === serverId);
    return group ? group.dms.map(dm => ({ id: dm.dmId, name: this.title(dm), preview: this.owners(dm) })) : [];
  }

  pane(group: ConversationAgentDmGroup, dm: ConversationAgentDmEntry, messages: readonly ConversationA2aMessage[], context: ConversationAgentDmPaneContext): ConversationChannelPaneProps {
    return {
      header: { kind: 'agent-dm', name: this.title(dm), scopeType: group.scopeType, scopeName: group.name },
      timeline: { items: this.items(dm, messages, context.viewerUserId ?? undefined), welcome: null, loading: context.loading, historyError: context.error, hasMore: context.hasOlder, loadingOlder: context.loadingOlder },
      composer: this.composer(context.composer),
      actions: {},
      interactionError: null,
    };
  }

  title(dm: ConversationAgentDmEntry): string {
    const names = dm.agents.map(agent => agent.displayName?.trim() || 'Unknown agent');
    return names.length ? names.join(' ↔ ') : 'Agent conversation';
  }

  private composer(context: ConversationAgentDmComposerContext | undefined): ConversationChannelPaneProps['composer'] {
    if (!context?.canSend) return { value: '', placeholder: '', lockedReason: this.readAlong };
    const first = context.recipientName?.trim().split(/\s+/u)[0];
    return {
      value: context.draft,
      placeholder: first ? `Message ${ first }` : 'Message this agent',
      lockedReason: null,
      sending: context.sending,
      sendError: context.sendError,
    };
  }

  private items(dm: ConversationAgentDmEntry, messages: readonly ConversationA2aMessage[], viewerUserId?: string): ConversationTimelineItem[] {
    const byMessage = new Map(messages.map(message => [message.id, message]));
    const ownerNames = new Map(dm.agents.map(agent => [agent.ownerUserId, agent.ownerDisplayName]));
    const items: ConversationTimelineItem[] = [];
    const timelineMessages: ConversationChannelMessage[] = messages.map(message => ({
      id: message.id,
      seq: message.seq,
      authorUserId: message.authorUserId,
      authorAgentId: message.authorAgentId ?? null,
      kind: message.kind === 'text' ? 'text' : 'a2a',
      body: message.body,
      createdAt: message.createdAt,
    }));
    for (const entry of this.presentation.timeline(timelineMessages, ownerNames, viewerUserId)) {
      if (entry.kind === 'day') {
        items.push({ kind: 'day', key: entry.key, label: this.days.label(entry.dateKey, entry.label) });
        continue;
      }
      const message = byMessage.get(entry.message.id) ?? (entry.message as ConversationA2aMessage);
      if (this.isHuman(message)) {
        // A person's own row, as in a channel: no A2A card, no storage caveat.
        const deliveryStatus = this.deliveryStatus(dm, message, viewerUserId);
        items.push({
          kind: 'message',
          key: entry.key,
          row: {
            messageId: message.id,
            rootId: message.threadRootId || message.id,
            authorName: entry.authorName,
            initials: entry.avatarInitials,
            tone: this.toner.tone(entry.authorId, viewerUserId),
            isAgent: false,
            mine: !!viewerUserId && entry.authorId === viewerUserId,
            role: null,
            timeLabel: entry.timeLabel,
            isoTime: message.createdAt,
            ...(deliveryStatus ? { deliveryStatus } : {}),
            segments: entry.segments,
            reactions: [],
            replyCount: 0,
            pinned: false,
            interactive: false,
          },
        });
        continue;
      }
      const sender = this.sender(dm, message);
      const recipient = this.recipient(dm, message);
      const owner = sender.person ?? 'its owner';
      const deliveryStatus = this.deliveryStatus(dm, message, viewerUserId);
      items.push({
        kind: 'a2a',
        key: entry.key,
        row: {
          messageId: message.id,
          rootId: message.threadRootId || message.id,
          authorName: sender.agent,
          initials: this.initials(sender.agent),
          tone: 'd',
          isAgent: true,
          mine: false,
          role: { text: `Agent · acts for ${ owner }`, tone: 'theirs' },
          timeLabel: entry.timeLabel,
          isoTime: message.createdAt,
          ...(deliveryStatus ? { deliveryStatus } : {}),
          segments: entry.segments,
          reactions: [],
          replyCount: 0,
          pinned: false,
          interactive: false,
        },
        card: {
          agentName: sender.agent,
          body: message.body,
          status: 'Stored',
          attribution: owner,
          storageOnlyCaveat: this.storageOnlyCaveat,
          sender,
          recipient,
        },
      });
    }
    return items;
  }

  /** Human rows carry authorKind 'human'; an older Cloud without authorKind only stored agent rows. */
  private isHuman(message: ConversationA2aMessage): boolean {
    return message.authorKind === 'human' || (message.authorKind === undefined && !message.authorAgentId && message.kind === 'text');
  }

  private deliveryStatus(dm: ConversationAgentDmEntry, message: ConversationA2aMessage, viewerUserId?: string): 'Not delivered' | 'Delivered' | undefined {
    if (!viewerUserId || message.deliveredAt === undefined) return undefined;
    const isOwnHumanMessage = this.isHuman(message) && message.authorUserId === viewerUserId;
    const sender = !this.isHuman(message) && message.authorKind !== 'system'
      ? this.participant(dm, message.authorAgentId)
      : undefined;
    if (!isOwnHumanMessage && sender?.ownerUserId !== viewerUserId) return undefined;
    return message.deliveredAt === null ? 'Not delivered' : 'Delivered';
  }

  private sender(dm: ConversationAgentDmEntry, message: ConversationA2aMessage): ConversationServerA2aCardEndpoint {
    const card = message.agentCard;
    const participant = this.participant(dm, card?.registrationId ?? message.authorAgentId);
    return {
      agent: this.text(card?.displayName) ?? this.text(participant?.displayName) ?? 'Unknown agent',
      person: this.text(card?.ownerDisplayName) ?? this.text(participant?.ownerDisplayName),
      device: this.text(card?.deviceLabel) ?? this.text(participant?.deviceLabel),
    };
  }

  private recipient(dm: ConversationAgentDmEntry, message: ConversationA2aMessage): ConversationServerA2aCardEndpoint | null {
    const participant = this.participant(dm, message.recipient?.registrationId ?? message.recipientAgentId);
    const agent = this.text(message.recipient?.displayName) ?? this.text(participant?.displayName);
    return agent ? { agent, person: this.text(participant?.ownerDisplayName), device: null } : null;
  }

  private participant(dm: ConversationAgentDmEntry, registrationId: string | null | undefined): AgentDmParticipant | undefined {
    return registrationId ? dm.agents.find(agent => agent.registrationId === registrationId) : undefined;
  }

  /** "for Ann · Bo": the people the two agents act for. */
  private owners(dm: ConversationAgentDmEntry): string {
    const owners = [...new Set(dm.agents.map(agent => this.text(agent.ownerDisplayName)).filter((name): name is string => !!name))];
    return owners.length ? `for ${ owners.join(' · ') }` : 'Agent conversation';
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private initials(label: string): string {
    return label.split(/\s+/u).filter(Boolean).slice(0, 2).map(part => Array.from(part)[0] ?? '').join('').toUpperCase() || '?';
  }
}
