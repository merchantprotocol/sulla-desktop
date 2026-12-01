// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ChannelAgent } from '@pkg/shared/conversationServerA2a';

/** Server membership as returned by conversation-servers:members. */
export interface ConversationMemberRailServerMember {
  userId: string;
  role: string;
}

/**
 * Directory facts for a member (org-conversations:directory). Presence and Sulla-team flags are not
 * supplied by any data source today; the matching sections render only when a caller provides them.
 */
export interface ConversationMemberRailDirectoryPerson {
  userId: string;
  displayName: string;
  presence?: ConversationMemberRailPresence;
  isSullaTeam?: boolean;
}

export type ConversationMemberRailPresence = 'online' | 'busy' | 'away' | 'offline';

/** Mockup layouts: organization servers group by role, public servers group by team/presence. */
export type ConversationMemberRailLayout = 'organization' | 'public';

export interface ConversationMemberRailInput {
  layout: ConversationMemberRailLayout;
  serverName: string;
  members: readonly ConversationMemberRailServerMember[];
  people: readonly ConversationMemberRailDirectoryPerson[];
  agents: readonly ChannelAgent[];
  currentUserId?: string;
  /** Heading for the agents group; the A2A channel uses "Agents in this channel". */
  agentsTitle?: ConversationMemberRailAgentsTitle;
  /**
   * Whether the server lets a guest's agent post. No data source supplies this today; leave it unset
   * and the rail omits the mockup's "Your agent can't post here." sentence rather than guessing.
   */
  guestAgentPosting?: 'allowed' | 'blocked';
}

export type ConversationMemberRailAgentsTitle = 'Agents' | 'Agents in this channel' | 'Agents posting here';

/** Mockup .rtag classes. */
export type ConversationMemberRailTagVariant = 'owner' | 'admin' | 'mod' | 'member' | 'guest' | 'team' | 'agent';

/** Mockup .avatar colour classes ('' is the default blue). */
export type ConversationMemberRailAvatarTone = '' | 'm' | 'd' | 'p' | 'r' | 't' | 'a';

/** Mockup .avatar.bot kinds: '' = your agent, 'theirs' = someone else's, 'sulla' = official. */
export type ConversationMemberRailAgentKind = '' | 'theirs' | 'sulla';

export interface ConversationMemberRailRow {
  id: string;
  kind: 'person' | 'agent';
  displayName: string;
  initials: string;
  avatarTone: ConversationMemberRailAvatarTone;
  agentKind: ConversationMemberRailAgentKind;
  presence?: ConversationMemberRailPresence;
  subtitle?: string;
  tag?: { label: string; variant: ConversationMemberRailTagVariant };
  offline: boolean;
}

export interface ConversationMemberRailGroup {
  id: string;
  title: string;
  /** Exact number of rows in the group. */
  count: number;
  /** The mockup hides the count on the Offline heading and shows it in the "N offline" line instead. */
  countInHeading: boolean;
  /** Every row, for an expanded group. */
  members: readonly ConversationMemberRailRow[];
  /** Rows shown while collapsed. */
  visible: readonly ConversationMemberRailRow[];
  hiddenCount: number;
  /** Text for the mockup's .more line, present only when rows are hidden. */
  moreLabel?: string;
}

export interface ConversationMemberRailServerCard {
  name: string;
  initials: string;
  summary: string;
}

export interface ConversationMemberRailView {
  serverCard?: ConversationMemberRailServerCard;
  /** Present only when the current user's real role is guest. */
  guestServerName?: string;
  /** True only when the current user is a guest and the caller said guest agents are blocked. */
  guestAgentsBlocked?: boolean;
  groups: readonly ConversationMemberRailGroup[];
}

export interface ConversationMemberRailProps {
  view: ConversationMemberRailView;
}
