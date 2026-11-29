// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const CONVERSATION_CHANNEL_KINDS = ['text', 'a2a', 'announcement', 'support'] as const;

export type ConversationChannelKind = typeof CONVERSATION_CHANNEL_KINDS[number];

export type ConversationChannelCreateInput = {
  serverId: string;
  name: string;
  kind: ConversationChannelKind;
  private?: boolean;
  memberUserIds?: readonly string[];
};

export type ConversationChannelCreated = {
  id: string;
  serverId: string;
  name: string;
  kind: ConversationChannelKind;
  private: boolean;
  memberUserIds: readonly string[];
};
