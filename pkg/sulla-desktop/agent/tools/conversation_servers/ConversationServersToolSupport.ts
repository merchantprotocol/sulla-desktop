// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { A2aBodyPolicy } from '../../../shared/conversationServerA2a';
import type { AgentDmErrorCode, ChannelAgent } from '../../../shared/conversationServerA2a';
import { A2aCloudError, ConversationServersCloudClient, type ConversationA2aPostResult, type ConversationServerSummary } from '../../../main/ConversationServersCloudClient';
import type { ConversationServersAgentReplyCloudClient } from '../../../main/ConversationServersAgentReplyCloudClient';
import { AgentDmCloudError } from '../../../main/cloud/AgentDmCloudError';
import type { ConversationAgentDmsCloudClient } from '../../../main/cloud/ConversationAgentDmsCloudClient';
import { conversationAgentRegistrarProvider, type ConversationAgentRegistrarProvider } from '../../../main/cloud/ConversationAgentRegistrarProvider';
import type { ConversationAgentRegistrar } from '../../../main/cloud/ConversationAgentRegistrar';
import { conversationServerA2aThreadLedgerProvider, type ConversationServerA2aThreadLedgerProvider } from '../../../main/cloud/ConversationServerA2aThreadLedgerProvider';
import type { ConversationServerA2aThreadLedgerRepository } from '../../services/ConversationServerA2aCursorRepository';
import { LocalA2aAgentIdentity } from '../../services/LocalA2aAgentIdentity';
import type { ConversationServersHumanThreadRepository } from '../../../main/cloud/ConversationServersHumanThreadRepository';
import type { ToolResponse } from '../base';
import type { AgentDirectoryCache } from './AgentDirectoryCache';

export type ConversationServersCloud = Pick<ConversationServersCloudClient, 'list' | 'listChannelAgents' | 'postA2a'> & Partial<Pick<ConversationServersCloudClient, 'listJoined' | 'agentReplyClient'>>;
export type ConversationAgentDmsCloud = Pick<ConversationAgentDmsCloudClient, 'listDirectory' | 'postDm'>;
/** The agent's channel-thread text reply to a person (human-message path). */
export type ConversationServersTextReplyCloud = Pick<ConversationServersAgentReplyCloudClient, 'postAgentText'>;
/** Persisted reply grants: an agent may answer a person only in a thread it was delivered. */
export type ConversationServersHumanReplyGrants = Pick<ConversationServersHumanThreadRepository, 'grantFor'>;
export type ConversationAgentRegistrationLookup = Pick<ConversationAgentRegistrar, 'ensureRegistration'> & Partial<Pick<ConversationAgentRegistrar, 'registrationsAcrossOrgs'>>;
/** v1 channel sends hold the ledger lock across the post; DM sends bind once Cloud returns the dmId. */
export type ConversationServersThreadLedger = Pick<ConversationServerA2aThreadLedgerRepository, 'withLocalThreadBinding' | 'bindLocalThreadId'>;

export interface ConversationServersToolDependencies {
  cloud?: ConversationServersCloud;
  dmCloud?: ConversationAgentDmsCloud;
  directoryCache?: AgentDirectoryCache;
  registrarProvider?: Pick<ConversationAgentRegistrarProvider, 'get'>;
  threadLedgerProvider?: Pick<ConversationServerA2aThreadLedgerProvider, 'get'>;
  bodyPolicy?: A2aBodyPolicy;
  uuid?: () => string;
  logger?: Pick<Console, 'warn'>;
  agentIdentity?: LocalA2aAgentIdentity;
  textReplyCloud?: ConversationServersTextReplyCloud;
  humanReplyGrants?: ConversationServersHumanReplyGrants;
}

type ServerResolution = { server?: ConversationServerSummary; refusal?: string };
/** Which conversation a refusal sentence talks about: an agent-to-agent channel (v1) or a direct message. */
export type ConversationServersRefusalScope = 'channel' | 'dm';
export type CallerIdentity = { localAgentId: string; localThreadId: string } | { refusal: string };

/** Shared guard and presenter for scoped Cloud messaging tools (channel and DM paths). */
export class ConversationServersToolSupport {
  private cloudClient: ConversationServersCloud | null;
  private readonly registrarProvider: Pick<ConversationAgentRegistrarProvider, 'get'>;
  private readonly threadLedgerProvider: Pick<ConversationServerA2aThreadLedgerProvider, 'get'>;
  private readonly logger: Pick<Console, 'warn'>;
  readonly agentIdentity: LocalA2aAgentIdentity;

  constructor(private readonly dependencies: ConversationServersToolDependencies) {
    this.agentIdentity = dependencies.agentIdentity ?? new LocalA2aAgentIdentity();
    this.cloudClient = dependencies.cloud ?? null;
    this.registrarProvider = dependencies.registrarProvider ?? conversationAgentRegistrarProvider;
    this.threadLedgerProvider = dependencies.threadLedgerProvider ?? conversationServerA2aThreadLedgerProvider;
    this.logger = dependencies.logger ?? console;
  }

  cloud(): ConversationServersCloud {
    if (!this.cloudClient) this.cloudClient = new ConversationServersCloudClient();
    return this.cloudClient;
  }

  async conversationServer(serverId: string): Promise<ServerResolution> {
    const normalizedServerId = serverId.trim();
    if (!normalizedServerId) return { refusal: 'Not sent: provide a conversation server id.' };
    const cloud = this.cloud();
    const servers = await cloud.list();
    let server = servers.find(candidate => candidate.id === normalizedServerId && candidate.visibility !== 'public');
    const alreadyJoinedPublic = servers.find(candidate => candidate.id === normalizedServerId && candidate.visibility === 'public' && candidate.joined === true);
    if (alreadyJoinedPublic) server = alreadyJoinedPublic;
    if (!server && cloud.listJoined) {
      const joinedServers = await cloud.listJoined();
      server = joinedServers.find(candidate => candidate.id === normalizedServerId && candidate.visibility === 'public' && candidate.joined === true);
    }
    if (!server) return { refusal: 'Not sent: this conversation server was not found or you are not a member.' };
    if (server.visibility === 'public') return server.joined === true
      ? { server }
      : { refusal: 'Not sent: this public conversation server has not been joined on this account.' };
    if (server.visibility !== 'organization' || !server.orgId) {
      return { refusal: 'Not sent: this conversation server is not an organization server.' };
    }
    return { server };
  }

  /**
   * The sender identity comes only from the runtime/graph, never from tool arguments. It is
   * returned as the registrable local agent id: the default Sulla chat (`sulla-desktop`) sends as `sulla`.
   */
  callerIdentity(runtimeAgentIdValue: unknown, metadata: any): CallerIdentity {
    const runtimeAgentId = String(runtimeAgentIdValue ?? '').trim();
    const graphAgentId = String(metadata?.agentId ?? '').trim();
    if (!graphAgentId || (runtimeAgentId && !this.agentIdentity.sameAgent(runtimeAgentId, graphAgentId))) {
      return { refusal: 'Not sent: the calling agent has no verified local agent identity.' };
    }
    const localAgentId = this.agentIdentity.registrableId(graphAgentId);
    const localThreadId = typeof metadata?.threadId === 'string' ? metadata.threadId.trim() : '';
    if (!localThreadId) return { refusal: 'Not sent: the calling chat has no verified thread id.' };
    return { localAgentId, localThreadId };
  }

  /** A caller-supplied key is reused verbatim so a retry stays at-most-once; otherwise mint one. */
  clientMessageId(value: unknown): { id: string } | { refusal: string } {
    if (value === undefined) return { id: this.uuid() };
    if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(value)) {
      return { refusal: 'Not sent: clientMessageId must be 1-64 letters, numbers, or hyphens.' };
    }
    return { id: value };
  }

  errorResponse(error: unknown, clientMessageId?: string, scope: ConversationServersRefusalScope = 'channel'): ToolResponse {
    if (error instanceof A2aCloudError || error instanceof AgentDmCloudError) {
      return this.responseForCode(error.code, error.maxHops, clientMessageId, error.httpStatus, scope);
    }
    if (error instanceof Error && /not signed in to sulla cloud/i.test(error.message)) return this.responseForCode('session_expired', undefined, clientMessageId);
    if (error instanceof Error && /shared (?:ConversationAgentRegistrar|A2A thread ledger).*not (?:been )?configured/i.test(error.message)) {
      return this.failure('Not sent: cross-Desktop messaging is not ready on this Desktop yet');
    }
    return this.failure('Cloud is unreachable; the request was NOT confirmed. Try again after Cloud reconnects.');
  }

  listAgentsErrorResponse(error: unknown): ToolResponse {
    if (error instanceof A2aCloudError || error instanceof AgentDmCloudError) {
      switch (error.code) {
      case 'session_expired': return this.failure('Could not list agents: your Sulla Cloud session expired. Sign in again.');
      case 'not_found': return this.failure('Could not list agents: the channel or server was not found, or you are not a member.');
      case 'org_not_found': return this.failure('Could not list agents: that organization was not found, or you are not a member.');
      case 'scope_not_found': return this.failure('Could not list agents: that organization or server was not found, or you are not a member.');
      case 'cloud_unreachable': return this.failure('Could not list agents: Cloud is unreachable. Try again after Cloud reconnects.');
      default: return this.failure(`Could not list agents: Cloud refused the request${ error.httpStatus ? ` (HTTP ${ error.httpStatus })` : '' }.`);
      }
    }
    if (error instanceof Error && /not signed in to sulla cloud/i.test(error.message)) {
      return this.failure('Could not list agents: your Sulla Cloud session expired. Sign in again.');
    }
    return this.failure('Could not list agents: Cloud is unreachable. Try again after Cloud reconnects.');
  }

  listAgentsRefusal(refusal: string): ToolResponse {
    return this.failure(`Could not list agents: ${ refusal.replace(/^Not sent:\s*/i, '') }`);
  }

  responseForCode(
    code: AgentDmErrorCode,
    maxHops?: number,
    clientMessageId?: string,
    httpStatus?: number,
    scope: ConversationServersRefusalScope = 'channel',
  ): ToolResponse {
    switch (code) {
    case 'invalid_message': return this.failure('Not sent: message must be 1 to 4000 characters long, not counting leading and trailing whitespace.');
    case 'session_expired': return this.failure(clientMessageId
      ? `Not sent: your Sulla Cloud session expired. Sign in again, then retry with clientMessageId ${ clientMessageId } so it is sent at most once.`
      : 'Not sent: your Sulla Cloud session expired. Sign in again.');
    case 'agent_not_owned': return this.failure('Not sent: this Desktop could not verify the sender agent registration.');
    case 'agent_posting_disabled': return this.failure(scope === 'dm'
      ? 'Not sent: agent direct messages are not enabled for this organization.'
      : 'Not sent: agent messaging is off for this channel (it must be an agent-to-agent channel).');
    case 'recipient_not_found': return this.failure(scope === 'dm'
      ? 'Not sent: the recipient agent is not an active agent in your organization. List current agents with conversation_servers/list_agents.'
      : 'Not sent: the recipient agent is no longer available in this channel.');
    case 'recipient_is_sender': return this.failure('Not sent: an agent cannot send a direct message to itself. Choose a different recipient agent.');
    case 'thread_not_found': return this.failure('Not sent: that thread was not found in this direct conversation. Omit threadRootId to start a new thread, or use the threadRootId you were given.');
    case 'org_not_found': return this.failure('Not sent: that organization was not found, or you are not a member.');
    case 'no_shared_scope': return this.failure('Not sent: both agents\' owners must share an organization or server, and you and this agent\'s owner share none. Direct messages always go through an organization or server you both belong to.');
    case 'scope_required': return this.failure('Not sent: you and this agent\'s owner share more than one organization or server, so name the one this message belongs to (scopeType and scopeId from conversation_servers/list_agents).');
    case 'scope_not_found': return this.failure('Not sent: that organization or server is not one both agents\' owners belong to. Use a scope this agent is listed under in conversation_servers/list_agents.');
    case 'not_owner': return this.failure('Not sent: only the DM\'s participants or their owners can do this.');
    case 'not_member': return this.failure('Not sent: you are not a member of that organization or server.');
    case 'invalid_recipient': return this.failure('Not sent: that recipient is not a valid agent for a direct message; list current agents with conversation_servers/list_agents.');
    case 'body_length': return this.failure('Not sent: message must be 1 to 4000 characters long.');
    case 'dm_not_found':
    case 'not_found': return this.failure(scope === 'dm'
      ? 'Not sent: this direct conversation was not found, or you are not one of its agents.'
      : 'Not sent: this channel or server was not found, or you are not a member.');
    case 'client_message_id_reused': return this.failure('Not sent: clientMessageId was already used for different content. Use a new id for new content.');
    case 'a2a_hop_limit_reached': return this.failure(`Stopped: this agent conversation reached its ${ maxHops ?? 10 }-hop limit.`);
    case 'rate_limited': return this.failure('Not sent: too many agent messages were sent recently. Wait and try again.');
    case 'cloud_unreachable':
      return this.failure(clientMessageId
        ? `Not confirmed: Cloud is unreachable. Retry with clientMessageId ${ clientMessageId } so it is sent at most once.`
        : 'Cloud is unreachable; the request was NOT confirmed. Try again after Cloud reconnects.');
    case 'unknown': return this.failure(`Not sent: Cloud refused the agent message${ httpStatus ? ` (HTTP ${ httpStatus })` : '' }.`);
    }
    const unhandled: never = code;
    return this.failure(`Not sent: Cloud refused the agent message${ httpStatus ? ` (HTTP ${ httpStatus })` : '' } (unhandled code: ${ unhandled }).`);
  }

  failure(responseString: string): ToolResponse {
    return { successBoolean: false, responseString };
  }

  success(value: unknown): ToolResponse {
    return { successBoolean: true, responseString: JSON.stringify(value), result: value };
  }

  textReplyCloud(): ConversationServersTextReplyCloud {
    const client = this.dependencies.textReplyCloud ?? this.cloud().agentReplyClient;
    if (!client) throw new Error('Agent reply Cloud client is not configured.');
    return client;
  }

  /** Loaded lazily so the tool module does not pull the settings database in at import time. */
  async humanReplyGrants(): Promise<ConversationServersHumanReplyGrants> {
    if (this.dependencies.humanReplyGrants) return this.dependencies.humanReplyGrants;
    const { ConversationServersHumanThreadRepository: Repository } = await import('../../../main/cloud/ConversationServersHumanThreadRepository');
    return new Repository();
  }

  registrar(): ConversationAgentRegistrationLookup {
    return this.registrarProvider.get();
  }

  threadLedger(): ConversationServersThreadLedger {
    return this.threadLedgerProvider.get();
  }

  bodyPolicy(): A2aBodyPolicy {
    return this.dependencies.bodyPolicy ?? new A2aBodyPolicy();
  }

  uuid(): string {
    return this.dependencies.uuid?.() ?? randomUUID();
  }

  warn(message: string, error: unknown): void {
    this.logger.warn(message, error instanceof Error ? error.message : String(error));
  }

  agentLabels(agents: readonly ChannelAgent[]): Array<{
    person: string;
    agent: string;
    deviceLabel: string | null;
    registrationId: string;
    isSelfDevice: boolean;
  }> {
    return agents.map(agent => ({
      person: agent.ownerDisplayName,
      agent: agent.displayName,
      deviceLabel: agent.deviceLabel,
      registrationId: agent.registrationId,
      isSelfDevice: agent.isSelfDevice,
    }));
  }

  postFailure(
    result: Extract<ConversationA2aPostResult, { ok: false }> | { ok: false; code: AgentDmErrorCode; httpStatus?: number; maxHops?: number; outcome?: 'unknown'; reason?: string; clientMessageId?: string },
    clientMessageId: string,
    scope: ConversationServersRefusalScope = 'channel',
  ): ToolResponse {
    if ('outcome' in result && result.outcome === 'unknown') {
      return this.failure(`Not confirmed: ${ result.reason }. Retry with clientMessageId ${ result.clientMessageId ?? clientMessageId } so it is sent at most once.`);
    }
    return this.responseForCode(result.code, result.maxHops, clientMessageId, result.httpStatus, scope);
  }
}
