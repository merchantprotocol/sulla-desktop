// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface ConversationRailServerViewModel {
  id: string;
  name: string;
  unreadCount?: number;
  mentionCount?: number;
}

export interface ConversationServerRailProps {
  activeDestinationId: string;
  publicServers: readonly ConversationRailServerViewModel[];
  organizationServers: readonly ConversationRailServerViewModel[];
}

export interface ConversationRailServerTileViewModel extends ConversationRailServerViewModel {
  initials: string;
  selected: boolean;
  unread: boolean;
  badgeCount: number | null;
}
