// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationA2aAgentCard } from './conversationServerA2a';

/** One side of a Cloud agent DM (`GET /conversation-servers/agent-dms`). */
export interface AgentDmParticipant {
  registrationId: string;
  displayName: string | null;
  ownerUserId: string;
  ownerDisplayName: string | null;
  deviceId: string;
  deviceLabel: string | null;
}

/** Cloud DM summary: one private conversation per org + unordered registration pair. */
export interface AgentDmSummary {
  dmId: string;
  orgId: string;
  agents: AgentDmParticipant[];
  latestSeq: number;
}

/** Cloud v1 a2a message DTO plus `dmId`/`orgId`; `serverId`/`channelId` are null for DM rows. */
export interface AgentDmMessage {
  id: string;
  dmId: string;
  orgId: string;
  serverId: string | null;
  channelId: string | null;
  seq: number;
  authorUserId: string;
  authorAgentId: string | null;
  kind: string;
  body: string;
  mentions?: string[];
  createdAt: string;
  editedAt?: string | null;
  threadRootId: string | null;
  replyCount?: number;
  reactions?: Array<{ emoji: string; count: number; reactedByMe: boolean }>;
  pinnedAt?: string | null;
  agentCard: ConversationA2aAgentCard | null;
  recipientAgentId: string | null;
  originDeviceId: string | null;
  clientMessageId: string | null;
  a2aHopCount: number | null;
  systemKind: string | null;
  maxHops: number | null;
  recipient: { registrationId: string; displayName: string | null } | null;
}

export interface AgentDmMessagePage {
  messages: AgentDmMessage[];
  hasMore: boolean;
  latestSeq: number;
}

/**
 * Agent DMs reuse the v1 A2A listener, cursors, dedupe window, thread ledger and inbox envelope.
 * They are addressed there as server `agent-dm` with the DM id in the channel slot, so cursor,
 * dedupe and thread-ledger keys become `…:agent-dm:<dmId>`. Cloud server ids are UUIDs, so the
 * scope can never collide with a real conversation server. A sender binding its chat thread
 * for a DM root uses the same scope: `ledger.withLocalThreadBinding('agent-dm', dmId, …)`.
 */
export class AgentDmScope {
  static readonly SERVER_ID = 'agent-dm';

  static isDm(serverId: unknown): boolean {
    return serverId === AgentDmScope.SERVER_ID;
  }
}
