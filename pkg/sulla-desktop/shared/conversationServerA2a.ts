// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelMessage } from '../main/ConversationServersCloudClient';

export interface AgentRegistration {
  registrationId: string;
  orgId: string;
  ownerUserId: string;
  deviceId: string;
  localAgentId: string;
  displayName: string;
  status: 'active' | 'archived';
}

export interface ChannelAgent {
  registrationId: string;
  localAgentId: string;
  displayName: string;
  ownerUserId: string;
  ownerDisplayName: string;
  deviceId: string;
  deviceLabel: string | null;
  isSelfDevice: boolean;
}

export interface A2aSender {
  registrationId: string;
  displayName: string;
  ownerDisplayName: string;
  deviceId: string;
  deviceLabel: string | null;
}

/** Cloud's ChannelMessageDto `agentCard` shape (display names may be SQL NULL). */
export interface ConversationA2aAgentCard {
  registrationId: string;
  displayName: string | null;
  ownerDisplayName: string | null;
  deviceId: string;
  deviceLabel: string | null;
}

export type ConversationA2aMessage = ConversationChannelMessage & {
  recipientAgentId: string;
  originDeviceId: string;
  clientMessageId: string;
  a2aHopCount: number;
  agentCard?: ConversationA2aAgentCard;
  recipient?: { registrationId: string; displayName: string };
  systemKind?: string | null;
  maxHops?: number | null;
};

export interface A2aPostRequest {
  serverId: string;
  channelId: string;
  threadRootId?: string;
  body: string;
  senderAgentId: string;
  recipientAgentId: string;
  clientMessageId: string;
}

export type A2aErrorCode =
  | 'invalid_message'
  | 'agent_not_owned'
  | 'recipient_not_found'
  | 'agent_posting_disabled'
  | 'not_found'
  | 'client_message_id_reused'
  | 'a2a_hop_limit_reached'
  | 'rate_limited'
  | 'session_expired'
  | 'cloud_unreachable'
  | 'unknown';

export type A2aPostResult =
  | { ok: true; message: ConversationA2aMessage; replayed: boolean }
  | { ok: false; code: A2aErrorCode; httpStatus?: number; maxHops?: number; retriable: boolean };

export interface A2aInboundEnvelope {
  cloudMessageId: string;
  serverId: string;
  channelId: string;
  threadRootId: string;
  localThreadId: string;
  seq: number;
  body: string;
  hopCount: number;
  sender: A2aSender;
  recipientRegistrationId: string;
  recipientLocalAgentId: string;
  receivedAt: string;
}

export interface RemoteA2aStopMetadata {
  serverId: string;
  channelId: string;
  threadRootId: string;
  maxHops: number;
  cloudMessageId: string;
}

export interface RemoteA2aSkipNotice {
  cloudMessageId: string;
  serverId: string;
  channelId: string;
  threadRootId: string;
  localThreadId: string;
  localAgentId: string;
  seq: number;
  reason: string;
}

export const A2A_MAX_BODY = 4000;
export const A2A_MIN_BODY = 1;
export const A2A_DEVICE_HEADER = 'X-Sulla-Device-Id';

export class A2aBodyPolicy {
  validate(body: string):
    | { ok: true; body: string }
    | { ok: false; reason: 'empty' | 'too_long'; length: number } {
    const normalizedBody = body.trim();
    if (normalizedBody.length < A2A_MIN_BODY) {
      return { ok: false, reason: 'empty', length: normalizedBody.length };
    }
    if (normalizedBody.length > A2A_MAX_BODY) {
      return { ok: false, reason: 'too_long', length: normalizedBody.length };
    }

    return { ok: true, body: normalizedBody };
  }
}
