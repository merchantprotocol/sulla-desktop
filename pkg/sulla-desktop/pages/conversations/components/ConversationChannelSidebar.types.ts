// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { NotificationLevel } from '../ConversationServersData';

export type ConversationSidebarServerVisibility = 'public' | 'organization';

export interface ConversationSidebarIdentity {
  initials: string;
  displayName: string;
  status: string;
  tone?: '' | 'm' | 'd' | 'p' | 'a';
}

export interface ConversationChannelSidebarServerViewModel {
  id: string;
  name: string;
  visibility: ConversationSidebarServerVisibility;
  memberCount?: number;
  /** "1 member" / "12 members", from ConversationMemberCountLabel; absent when the count is unknown. */
  memberCountLabel?: string;
  /** Render only when the connected data source actually asserts verification. */
  verified?: boolean;
  defaultNotificationLevel?: NotificationLevel;
  currentUserRole?: string;
  connectionStatus?: 'connected' | 'connecting' | 'offline';
}

/** The cog panel's "Server profile" summary; present only for owners and admins, who may edit it. */
export interface ConversationChannelSidebarProfileViewModel {
  /** One short line per setting, e.g. "Listed in Discover · Developers". "Not set" when Cloud sent nothing. */
  lines: readonly string[];
}

export interface ConversationChannelSidebarChannelViewModel {
  id: string;
  name: string;
  kind: 'text' | 'a2a' | 'announcement';
  isPrivate: boolean;
  unreadCount?: number;
  mentionCount?: number;
  notificationAvailable?: boolean;
  notificationLevel?: NotificationLevel;
  /** The signed-in member's per-channel choice, if they chose one. */
  notificationPreference?: NotificationLevel | null;
  /** Effective fallback after channel/server defaults; shown by the reset action. */
  serverDefaultLevel?: NotificationLevel;
  /** The channel's default for every member (owners/admins set it); null when it inherits the server default. */
  channelDefaultLevel?: NotificationLevel | null;
  notificationMenuOpen?: boolean;
}

/** An agent DM that came through this server; opening it shows the read-only conversation. */
export interface ConversationChannelSidebarAgentDmViewModel {
  id: string;
  name: string;
  preview: string;
}

export interface ConversationChannelSidebarProps {
  server: ConversationChannelSidebarServerViewModel;
  channels: readonly ConversationChannelSidebarChannelViewModel[];
  selectedChannelId: string;
  canCreateChannels?: boolean;
  serverSettingsOpen?: boolean;
  /** Owners/admins only: the Server profile section in the server settings panel. */
  serverProfile?: ConversationChannelSidebarProfileViewModel | null;
  footer?: ConversationSidebarIdentity | null;
  /** Agent DMs scoped to this server (the "Agent messages" category); omitted when there are none. */
  agentDms?: readonly ConversationChannelSidebarAgentDmViewModel[];
  selectedAgentDmId?: string | null;
}
