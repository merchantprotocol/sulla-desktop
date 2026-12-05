// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationA2aInfoViewBuilder } from './ConversationA2aInfoViewBuilder';
import { ConversationMemberCountLabel } from './ConversationMemberCountLabel';
import { ConversationMemberNames, type ConversationNamedPerson } from './ConversationMemberNames';
import type { RelayState } from './ConversationScreenStore';
import type { ConversationChannel, ConversationServer, NotificationLevel } from './ConversationServersData';
import type { ConversationServersState } from './ConversationServersController';
import { MemberRailGrouper } from './MemberRailGrouper';
import { ConversationRoleNormalizer } from './ConversationRoleNormalizer';
import { ConversationServerProfileSummary } from './ConversationServerProfileSummary';
import type { ConversationA2aInfoView } from './components/ConversationA2aInfoPanel.types';
import type { ConversationChannelSidebarChannelViewModel, ConversationChannelSidebarProps, ConversationSidebarIdentity } from './components/ConversationChannelSidebar.types';
import type { ConversationMentionCandidate } from './components/ConversationComposer.types';
import type { ConversationMemberRailView } from './components/ConversationMemberRail.types';
import type { ConversationServerRailProps } from './components/ConversationServerRail.types';
import type { ConversationChannelMemberOption } from './components/CreateConversationChannelDialog.types';

/** The page-level choices the sidebar renders: which bell menu and whether the server settings card is open. */
export interface ConversationSidebarUiState { notifyMenuChannelId: string; serverSettingsOpen: boolean }

/** The right-hand `.side` for a server channel: the member rail, or the A2A channel's info panel. */
export type ConversationSideView = { kind: 'members'; view: ConversationMemberRailView } | { kind: 'a2a'; view: ConversationA2aInfoView };

/**
 * Maps real server, channel, member and preference data into the approved rail, channel sidebar,
 * member rail and create-channel props. Nothing is invented: absent counts and statuses stay absent.
 */
export class ConversationServerViewBuilder {
  private readonly roles = new ConversationRoleNormalizer();

  constructor(
    private readonly grouper: MemberRailGrouper = new MemberRailGrouper(),
    private readonly a2aInfo: ConversationA2aInfoViewBuilder = new ConversationA2aInfoViewBuilder(new MemberRailGrouper()),
    private readonly memberCountLabel: ConversationMemberCountLabel = new ConversationMemberCountLabel(),
    private readonly profileSummary: ConversationServerProfileSummary = new ConversationServerProfileSummary(),
  ) {}

  /** Names for the selected server: usable org directory, exact-org membership fallback, then profile. */
  names(state: ConversationServersState, extra: readonly ConversationNamedPerson[]): ConversationMemberNames {
    return new ConversationMemberNames().add(state.people).add(extra);
  }

  rail(state: ConversationServersState, destination: string, homeBadgeCount: number | null): ConversationServerRailProps {
    const tile = (server: ConversationServer) => ({ id: server.id, name: server.name, ...this.serverCounts(state, server) });
    return {
      activeDestinationId: destination,
      homeBadgeCount,
      publicServers: state.servers.filter(server => server.visibility === 'public').map(tile),
      organizationServers: state.servers.filter(server => server.visibility === 'organization').map(tile),
    };
  }

  sidebar(
    state: ConversationServersState,
    server: ConversationServer,
    options: { canManage: boolean; canEditProfile?: boolean; currentUserId: string; relay: RelayState; footer: ConversationSidebarIdentity | null; ui: ConversationSidebarUiState },
  ): ConversationChannelSidebarProps {
    const role = this.roleOf(state, server, options.currentUserId);
    const memberCount = server.visibility === 'organization' ? state.people.length || state.members.length : state.members.length;
    const memberCountLabel = this.memberCountLabel.format(memberCount);
    return {
      server: {
        id: server.id,
        name: server.name,
        visibility: server.visibility,
        // Staff-designated by Sulla (Cloud's official registry): the mockup's verified badge after the name.
        ...(server.visibility === 'public' && server.discoverMetadata?.official === true ? { verified: true } : {}),
        ...(memberCount > 0 ? { memberCount } : {}),
        ...(memberCountLabel ? { memberCountLabel } : {}),
        // Only owners and admins may change the server default (Workers: mayManage), so others get no settings cog.
        ...(options.canManage ? { defaultNotificationLevel: server.notificationDefault } : {}),
        ...(server.visibility === 'organization' && role ? { currentUserRole: role } : {}),
        ...(options.relay !== 'unknown' ? { connectionStatus: options.relay } : {}),
      },
      channels: state.channels.map(channel => this.channel(state, server, channel, options.ui.notifyMenuChannelId)),
      selectedChannelId: state.selectedChannelId,
      canCreateChannels: options.canManage,
      serverSettingsOpen: options.ui.serverSettingsOpen,
      // Owners and admins only (Workers: mayManage); members never see the profile section.
      serverProfile: options.canManage && options.canEditProfile ? { lines: this.profileSummary.lines(server) } : null,
      footer: options.footer,
    };
  }

  /** Support forums and unknown kinds stay visible as text channels; no channel is ever dropped. */
  channel(state: ConversationServersState, server: ConversationServer, channel: ConversationChannel, openMenu: string): ConversationChannelSidebarChannelViewModel {
    const kind: ConversationChannelSidebarChannelViewModel['kind'] = channel.kind === 'a2a' || channel.kind === 'announcement' ? channel.kind : 'text';
    const counts = this.channelCounts(state, channel);
    return {
      id: channel.id,
      name: channel.name,
      kind,
      isPrivate: channel.private,
      ...counts,
      notificationAvailable: channel.notificationAvailable !== false,
      notificationLevel: channel.notificationLevel,
      notificationPreference: channel.notificationPreference ?? null,
      serverDefaultLevel: channel.notificationOverride ?? server.notificationDefault,
      channelDefaultLevel: channel.notificationOverride ?? null,
      notificationMenuOpen: openMenu === channel.id,
    };
  }

  /** Unread badges follow the notification level: Nothing shows none, @mentions shows only mentions. */
  channelCounts(state: ConversationServersState, channel: ConversationChannel): { unreadCount?: number; mentionCount?: number } {
    const row = state.unreadByChannel[channel.id];
    if (!row || channel.notificationLevel === 'nothing') return {};
    const mentions = row.mentionCount ?? row.mentions ?? 0;
    const unread = row.unreadCount ?? row.unread ?? 0;
    return channel.notificationLevel === 'mentions' ? (mentions > 0 ? { mentionCount: mentions } : {}) : { unreadCount: unread, mentionCount: mentions };
  }

  side(state: ConversationServersState, server: ConversationServer, channel: ConversationChannel | undefined, names: ConversationMemberNames, currentUserId: string): ConversationSideView {
    const members = this.visibleMembers(state, server, channel);
    const people = members.map(member => ({ userId: member.userId, displayName: names.nameOf(member.userId) }));
    const layout = server.visibility === 'organization' ? 'organization' as const : 'public' as const;
    if (channel?.kind === 'a2a') {
      return { kind: 'a2a', view: this.a2aInfo.build({ layout, serverName: server.name, members, people, agents: state.agents, currentUserId }) };
    }
    return { kind: 'members', view: this.grouper.build({ layout, serverName: server.name, members, people, agents: state.agents, currentUserId }) };
  }

  /** Private channels list their own members; organization servers list the org; public servers their members. */
  visibleMembers(state: ConversationServersState, server: ConversationServer, channel: ConversationChannel | undefined): { userId: string; role: string }[] {
    const roles = new Map<string, string>();
    for (const member of state.members) roles.set(member.userId, member.role);
    for (const person of state.people) if (person.role) roles.set(person.userId, person.role);
    const source = channel?.private
      ? (channel.memberUserIds ?? []).map(userId => ({ userId, role: roles.get(userId) ?? '' }))
      : server.visibility === 'organization' && state.people.length
        ? state.people.map(person => ({ userId: person.userId, role: person.role ?? roles.get(person.userId) ?? '' }))
        : state.members;
    const unique = new Map<string, { userId: string; role: string }>();
    for (const member of source) {
      if (!member.userId || unique.has(member.userId)) continue;
      unique.set(member.userId, { userId: member.userId, role: member.userId === server.ownerUserId ? 'owner' : member.role });
    }
    return [...unique.values()];
  }

  /** People who may be added to a private channel: everyone but the creator, who Workers adds automatically. */
  channelMemberOptions(state: ConversationServersState, server: ConversationServer, names: ConversationMemberNames, currentUserId: string): ConversationChannelMemberOption[] {
    return this.visibleMembers(state, server, undefined)
      .filter(member => member.userId !== currentUserId)
      .map(member => ({ userId: member.userId, name: names.nameOf(member.userId), ...(member.role ? { role: member.role } : {}) }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /**
   * Only people with a real name can be picked; "Member" would make an ambiguous mention.
   * Agents are deliberately not offered: a human post is `{ body, kind: 'text' }`, and Workers keeps only
   * `<@id>` tokens whose id is a user who can see the channel (`audienceAmong`), so an agent registration
   * id is dropped and no agent would act on it. Agents are addressed only by A2A posts (`recipientAgentId`).
   */
  mentionCandidates(state: ConversationServersState, server: ConversationServer, channel: ConversationChannel | undefined, names: ConversationMemberNames, currentUserId: string): ConversationMentionCandidate[] {
    return this.visibleMembers(state, server, channel)
      .filter(member => member.userId !== currentUserId && names.has(member.userId))
      .map(member => ({ id: member.userId, name: names.nameOf(member.userId), kind: 'human' as const }));
  }

  notificationLabel(level: NotificationLevel): string {
    return level === 'all' ? 'All messages' : level === 'mentions' ? 'Only @mentions' : 'Nothing';
  }

  private serverCounts(state: ConversationServersState, server: ConversationServer): { unreadCount?: number; mentionCount?: number } {
    if (server.id !== state.selectedServerId) return {};
    let unreadCount = 0, mentionCount = 0;
    for (const channel of state.channels) {
      const counts = this.channelCounts(state, channel);
      unreadCount += counts.unreadCount ?? 0;
      mentionCount += counts.mentionCount ?? 0;
    }
    return { ...(unreadCount ? { unreadCount } : {}), ...(mentionCount ? { mentionCount } : {}) };
  }

  private roleOf(state: ConversationServersState, server: ConversationServer, userId: string): string {
    if (!userId) return '';
    const raw = server.ownerUserId === userId ? 'owner'
      : state.people.find(person => person.userId === userId)?.role ?? state.members.find(member => member.userId === userId)?.role ?? '';
    const role = this.roles.normalize(raw) ?? raw.trim();
    return role ? role[0].toUpperCase() + role.slice(1) : '';
  }
}
