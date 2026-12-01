// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationSidebarIdentity } from './ConversationChannelSidebar.types';

export type ConversationDmSection = 'dms' | 'people' | 'agent-threads';
export type ConversationDmAvatarTone = '' | 'm' | 'd' | 'p' | 'a';

export interface ConversationDmRowViewModel {
  id: string;
  name: string;
  initials: string;
  preview: string;
  unreadCount?: number;
  avatarTone?: ConversationDmAvatarTone;
  /** Optional only when a real conversation-to-organization mapping exists. */
  contextInitials?: string;
  contextName?: string;
}

/** Agent DMs that came through one org or server, under that org/server's name (D14). */
export interface ConversationAgentDmGroupViewModel {
  key: string;
  name: string;
  scopeType: 'org' | 'server';
  rows: readonly ConversationDmRowViewModel[];
}

export interface ConversationDmSidebarProps {
  selectedSection: ConversationDmSection;
  selectedConversationId?: string | null;
  conversations: readonly ConversationDmRowViewModel[];
  counts?: Partial<Record<ConversationDmSection, number | null>>;
  footer?: ConversationSidebarIdentity | null;
  /** Agent threads section only: read-only agent DMs grouped by the org/server they came through. */
  agentDmGroups?: readonly ConversationAgentDmGroupViewModel[];
  selectedAgentDmId?: string | null;
}
