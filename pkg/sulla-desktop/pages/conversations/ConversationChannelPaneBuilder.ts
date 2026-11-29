// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationChannelMessagePresentation } from './ConversationChannelMessagePresentation';
import { ConversationChannelPaneCopy } from './ConversationChannelPaneCopy';
import type { ConversationChannelSessionState } from './ConversationChannelSession';
import { ConversationServerA2aCardAdapter } from './ConversationServerA2aCardAdapter';
import type { ConversationChannel, ConversationServer } from './ConversationServersData';
import { ConversationChannelTimelineItems, ConversationDayLabeler } from './ConversationTimelineItems';
import type { ConversationChannelHeader, ConversationChannelPaneProps } from './components/ConversationChannelPane.types';
import type { ConversationMentionCandidate } from './components/ConversationComposer.types';
import type { ConversationThreadPaneProps } from './components/ConversationThreadPane.types';

/** Facts about the viewer and the page that decide what the channel pane may offer. */
export interface ConversationChannelPaneContext {
  server: ConversationServer;
  channel: ConversationChannel;
  /** The organization's display name, for the header pill on organization servers. */
  organizationName: string | null;
  names: ReadonlyMap<string, string>;
  viewerUserId: string;
  canManage: boolean;
  online: boolean;
  mentionCandidates: readonly ConversationMentionCandidate[];
  membersOpen: boolean;
  /** Whether a real join action is wired for the not-joined public server prompt. */
  joinAvailable: boolean;
  /** A page-level notice (server/channel vanished, a server write failed). */
  notice: string | null;
}

/**
 * Builds the approved channel pane and thread pane props from the channel session. Permissions follow
 * the deployment capabilities and the viewer's role; a public server the viewer hasn't joined shows the
 * welcome block and a locked composer with Join instead of a history error.
 */
export class ConversationChannelPaneBuilder {
  constructor(
    private readonly presentation: ConversationChannelMessagePresentation = new ConversationChannelMessagePresentation(),
    private readonly items: ConversationChannelTimelineItems = new ConversationChannelTimelineItems(new ConversationServerA2aCardAdapter(), new ConversationDayLabeler()),
    private readonly copy: ConversationChannelPaneCopy = new ConversationChannelPaneCopy(),
  ) {}

  header(context: ConversationChannelPaneContext): ConversationChannelHeader {
    const { server, channel } = context;
    return {
      kind: 'channel',
      channelName: channel.name,
      channelKind: channel.kind === 'a2a' || channel.kind === 'announcement' ? channel.kind : 'text',
      isPrivate: channel.private,
      serverName: server.name,
      serverVisibility: server.visibility,
      organizationName: server.visibility === 'organization' ? context.organizationName : null,
    };
  }

  /** Posting in an announcement channel is for owners and admins only. */
  canPost(context: ConversationChannelPaneContext): boolean {
    return context.channel.kind !== 'announcement' || context.canManage;
  }

  pane(session: ConversationChannelSessionState, context: ConversationChannelPaneContext): ConversationChannelPaneProps {
    const header = this.header(context);
    const view = session.view;
    const capabilities = view.capabilities;
    const joinRequired = session.joinRequired;
    const entries = this.presentation.timeline(view.messages, context.names, context.viewerUserId);
    const lockedReason = joinRequired
      ? `Join ${ context.server.name } to post in #${ context.channel.name }.`
      : this.copy.lockedReason(header, this.canPost(context), context.online);
    return {
      header,
      timeline: {
        items: this.items.build(entries, context.server.visibility, context.viewerUserId),
        welcome: { channelName: header.channelName, channelKind: header.channelKind, isPrivate: header.isPrivate, serverName: header.serverName },
        canReact: capabilities.conversationChannelReactions && !joinRequired,
        canThread: capabilities.conversationChannelThreads && !joinRequired,
        canPin: capabilities.conversationChannelPins && context.canManage,
        busyMessageIds: view.busyMessageIds,
        loading: view.loading && !view.messages.length,
        loadingOlder: view.loadingOlder,
        hasMore: view.hasMore,
        historyError: joinRequired ? null : view.historyError,
        pageError: view.pageError,
      },
      composer: {
        value: session.draft,
        placeholder: this.copy.placeholder(header),
        agentChannel: header.channelKind === 'a2a',
        lockedReason,
        lockedAction: joinRequired && context.joinAvailable && context.online ? 'Join server' : null,
        sending: session.sending,
        sendError: session.sendError,
        mentionCandidates: context.mentionCandidates,
        attachmentsAvailable: false,
      },
      actions: { notifications: context.channel.notificationAvailable !== false, members: true, membersOpen: context.membersOpen },
      interactionError: view.interactionError ?? context.notice,
    };
  }

  /** Null when no thread is open. Replies follow the same posting rule as the channel. */
  thread(session: ConversationChannelSessionState, context: ConversationChannelPaneContext): ConversationThreadPaneProps | null {
    const view = session.view;
    if (!view.threadRootId) return null;
    const thread = view.thread;
    const messages = thread.root ? [thread.root, ...thread.replies] : thread.replies;
    const entries = this.presentation.timeline(messages, context.names, context.viewerUserId);
    const canReply = view.capabilities.conversationChannelThreads && this.canPost(context) && context.online && !session.joinRequired;
    return {
      channelName: context.channel.name,
      items: this.items.build(entries, context.server.visibility, context.viewerUserId),
      composer: {
        value: session.threadDraft,
        placeholder: this.copy.threadPlaceholder(),
        lockedReason: canReply ? null : this.copy.lockedReason(this.header(context), false, context.online),
        sending: thread.sending,
        sendError: thread.replyError,
        mentionCandidates: context.mentionCandidates,
      },
      canReact: view.capabilities.conversationChannelReactions,
      canPin: view.capabilities.conversationChannelPins && context.canManage,
      busyMessageIds: view.busyMessageIds,
      loading: thread.loading,
      loadingOlder: thread.loadingOlder,
      hasMore: thread.hasMore,
      loadError: thread.loadError,
      pageError: thread.pageError,
      canReply,
    };
  }
}
