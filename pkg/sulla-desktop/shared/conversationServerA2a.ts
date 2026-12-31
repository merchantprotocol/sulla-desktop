// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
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

export type AgentDmScopeType = 'org' | 'server';

/**
 * The organization or conversation server an agent DM lives in. Both agents' owners must belong
 * to it (Jonathon 2026-12-01). `scopeName` is null when an older Cloud sent only `orgId`.
 */
export interface AgentDmScope {
  scopeType: AgentDmScopeType;
  scopeId: string;
  scopeName: string | null;
}

/**
 * Route 1 directory row: the v1 channel-agent DTO plus the scope it was listed in. An agent reachable
 * in two scopes appears once per scope. `orgId` is the org scope id, null for a server group.
 */
export interface AgentDirectoryEntry extends ChannelAgent, AgentDmScope {
  orgId: string | null;
}

/** Route 1 grouped view: one group per org or server the caller belongs to. */
export interface AgentDirectoryGroup extends AgentDmScope {
  agents: AgentDirectoryEntry[];
}

export interface AgentDirectoryListing {
  groups: AgentDirectoryGroup[];
  agents: AgentDirectoryEntry[];
}

/** One side of an agent DM as listed by route 3 (no localAgentId or self-device flag). */
export interface AgentDmParticipant {
  registrationId: string;
  displayName: string;
  ownerUserId: string;
  ownerDisplayName: string;
  deviceId: string;
  deviceLabel: string | null;
}

/** The private DM conversation for one unordered registration pair inside one org or server. */
export interface AgentDmRef {
  dmId: string;
  /** Org scope id (kept for older Desktops); null for a server-scoped DM. */
  orgId: string | null;
  scope: AgentDmScope;
}

/** Route 3 row as Cloud sends it: scope fields are absent on older Cloud, orgId is null for server scope. */
export interface AgentDmSummary {
  dmId: string;
  orgId: string | null;
  serverId?: string | null;
  scopeType?: AgentDmScopeType;
  scopeId?: string;
  scopeName?: string;
  agents: AgentDmParticipant[];
  latestSeq: number;
}

export interface AgentDmMessagesPage {
  messages: ConversationA2aMessage[];
  hasMore: boolean;
  latestSeq: number;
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
  /** Cloud delivery receipt; omitted by older Workers builds. */
  deliveredAt?: string | null;
  /** Agent-DM list routes distinguish human-authored rows from A2A and system rows. */
  authorKind?: 'human' | 'agent' | 'system';
  agentCard?: ConversationA2aAgentCard;
  recipient?: { registrationId: string; displayName: string };
  systemKind?: string | null;
  maxHops?: number | null;
  /** Set only on agent-DM messages; serverId/channelId are null there. */
  dmId?: string | null;
  orgId?: string | null;
  scopeType?: AgentDmScopeType | null;
  scopeId?: string | null;
  scopeName?: string | null;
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

/** Route 2 request. The sender registration always comes from the shared registrar, never tool input. */
export interface AgentDmPostRequest {
  senderAgentId: string;
  recipientAgentId: string;
  body: string;
  clientMessageId: string;
  threadRootId?: string;
  /** Explicit DM scope; omitted lets Cloud pick the only shared one (or refuse with candidates). */
  scope?: Pick<AgentDmScope, 'scopeType' | 'scopeId'>;
}

/** Human-authored DM route body; the user identity always comes from the Cloud session. */
export interface AgentDmHumanMessagePostRequest {
  recipientAgentId: string;
  body: string;
  clientMessageId: string;
  threadRootId?: string;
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

/** DM refusals add codes to v1; kept separate so v1's exhaustive switches stay unchanged. */
export type AgentDmErrorCode = A2aErrorCode | 'recipient_is_sender' | 'thread_not_found' | 'org_not_found'
  | 'no_shared_scope' | 'scope_required' | 'scope_not_found' | 'dm_not_found' | 'not_owner'
  | 'not_member' | 'invalid_recipient' | 'body_length';

export type AgentDmPostResult =
  | { ok: true; message: ConversationA2aMessage; dm: AgentDmRef; replayed: boolean }
  | {
    ok: false; code: AgentDmErrorCode; httpStatus?: number; maxHops?: number; retriable: boolean;
    outcome?: 'unknown'; reason?: string; clientMessageId?: string;
    /** Set with scope_required: the orgs/servers both owners share; the agent must name one. */
    candidates?: AgentDmScope[];
  };

export type AgentDmHumanMessagePostResult =
  | { ok: true; message: ConversationA2aMessage; replayed: boolean }
  | {
    ok: false; code: AgentDmErrorCode; httpStatus?: number; retriable: boolean;
    outcome?: 'unknown'; reason?: string; clientMessageId?: string;
  };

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
  /** Agent DMs only: the org/server the DM belongs to, shown on the A2A card. */
  scope?: AgentDmScope;
  /**
   * Set only when a person (not an agent) wrote the row in Sulla Conversations. `sender` then names the
   * person; its registrationId is a placeholder and is never a reply recipient.
   */
  authorKind?: 'human';
  /** Human DM rows only: the DM participant the agent answers (the other side of the DM), when known. */
  replyRecipientAgentId?: string | null;
  /** Locally-originated channel context, used to route replies without turning it into a Cloud room. */
  origin?: A2aInboundOrigin;
}

export type ChannelName = 'slack' | 'discord' | 'teams' | 'email';
export interface A2aInboundOrigin {
  channel: ChannelName;
  workspaceId: string;
  conversationId: string;
  threadKey: string;
  eventId: string;
  senderId: string;
  trustLevel: 'directive' | 'information_only';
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
/** Thread-ledger scope for DMs: ledger serverId is this constant and channelId is the dmId. */
export const A2A_DM_LEDGER_SERVER_ID = 'agent-dm';

/** Reads DM scope fields from Cloud JSON, falling back to `orgId` as an unnamed org scope for older Cloud. */
export class AgentDmScopeParser {
  fromRecord(value: unknown): AgentDmScope | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const scopeId = this.text(record.scopeId);
    if ((record.scopeType === 'org' || record.scopeType === 'server') && scopeId) {
      return { scopeType: record.scopeType, scopeId, scopeName: this.text(record.scopeName) };
    }
    const orgId = this.text(record.orgId);
    return orgId ? { scopeType: 'org', scopeId: orgId, scopeName: null } : null;
  }

  candidates(value: unknown): AgentDmScope[] {
    if (!Array.isArray(value)) return [];
    return value.map(candidate => this.fromRecord(candidate))
      .filter((scope): scope is AgentDmScope => scope !== null);
  }

  /** Short human label, e.g. `organization "Acme"` or `server "Design Guild"`. */
  label(scope: AgentDmScope): string {
    const kind = scope.scopeType === 'server' ? 'server' : 'organization';
    return scope.scopeName ? `${ kind } "${ scope.scopeName }"` : `${ kind } ${ scope.scopeId }`;
  }

  same(scope: Pick<AgentDmScope, 'scopeType' | 'scopeId'>, other: Pick<AgentDmScope, 'scopeType' | 'scopeId'>): boolean {
    return scope.scopeType === other.scopeType && scope.scopeId === other.scopeId;
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }
}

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
