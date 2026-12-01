// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aPostResult } from '../shared/conversationServerA2a';

export type ConversationServerNotificationLevel = 'all' | 'mentions' | 'nothing';
export type ConversationServerSummary = ConversationServerDto;
/** Create payload, including the public profile fields; see shared/conversationServerProfileContract. */
export type CreateConversationServerInput = import('../shared/conversationServerProfileContract').CreateConversationServerProfileInput;
export type ConversationChannelSummary = ConversationChannelDto;
export type ConversationServerDiscovery = 'listed' | 'unlisted' | 'invite_only';
/** Staff-managed Discover facts Cloud attaches to listed public servers; absent when neither applies. */
export type ConversationServerDiscoverMetadata = { official?: true; popularity?: { rank: number; expiresAt: number } };
export type ConversationServerDto = {
  id: string; name: string; visibility: 'public' | 'organization'; orgId?: string; ownerUserId: string; notificationDefault: ConversationServerNotificationLevel;
  discovery?: ConversationServerDiscovery; joined?: boolean; createdAt?: string; discoverMetadata?: ConversationServerDiscoverMetadata;
  /** Optional: Cloud does not send it yet. Discover draws a member count only when it is a real number. */
  memberCount?: number;
  /** Profile fields (sulla-workers #434); absent on a Cloud that does not store server profiles yet. */
  description?: string; category?: import('../shared/conversationServerProfileContract').ConversationServerCategory | null;
  agentPolicy?: import('../shared/conversationServerProfileContract').ConversationServerAgentPolicy; a2aEnabled?: boolean;
  /** Discover only (sulla-workers CLOUD-3): present only when the server's presence object answered; absent is never zero. */
  onlineCount?: number;
};
/** Display-only Discover row: owner and notification fields never leave the main process. */
export type ConversationDiscoverServer = Pick<ConversationServerDto,
  'id' | 'name' | 'joined' | 'discovery' | 'discoverMetadata' | 'memberCount' | 'onlineCount' | 'description' | 'category' | 'agentPolicy' | 'a2aEnabled'> & { visibility: 'public' };
/** Membership confirmation Cloud returns for both public join and invite redemption. */
export type ConversationServerMembershipResult = { serverId: string; joined: true };
export type ConversationChannelDto = { id: string; serverId: string; name: string; kind: 'text' | 'a2a' | 'announcement'; private: boolean; memberUserIds?: string[] };
export type ConversationChannelMessage = {
  id: string; seq: number; authorUserId: string; authorAgentId?: string | null; kind: string; body: string; createdAt: string;
  serverId?: string; channelId?: string; mentions?: string[]; editedAt?: string | null; threadRootId?: string | null;
  replyCount?: number; reactions?: Array<{ emoji: string; count: number; reactedByMe: boolean }>; pinnedAt?: string | null;
  agentCard?: { registrationId: string; displayName: string | null; ownerDisplayName: string | null; deviceId: string; deviceLabel: string | null } | null;
  recipientAgentId?: string | null; originDeviceId?: string | null; clientMessageId?: string | null; a2aHopCount?: number | null;
  systemKind?: string | null; maxHops?: number | null; recipient?: { registrationId: string; displayName: string | null } | null;
};
export type ConversationServerMemberDto = { userId: string; role: string };

/** Sender tools need an id and reason when Cloud may have accepted an unconfirmed post. */
export type ConversationA2aUnknownStateResult = Extract<A2aPostResult, { ok: false }> & {
  clientMessageId: string;
  outcome: 'unknown';
  reason: string;
};
export type ConversationA2aPostResult = A2aPostResult | ConversationA2aUnknownStateResult;
