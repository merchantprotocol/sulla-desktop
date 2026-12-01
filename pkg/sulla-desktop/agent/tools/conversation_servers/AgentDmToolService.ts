// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  A2A_DM_LEDGER_SERVER_ID,
  AgentDmScopeParser,
  type AgentDirectoryEntry,
  type AgentDirectoryListing,
  type AgentDmPostRequest,
  type AgentDmScope,
} from '../../../shared/conversationServerA2a';
import { ConversationAgentDmsCloudClient, type AgentDirectoryFilter } from '../../../main/cloud/ConversationAgentDmsCloudClient';
import type { ToolResponse } from '../base';
import { agentDirectoryCache, type AgentDirectoryCache } from './AgentDirectoryCache';
import { AgentDmScopeSelector, type AgentDmScopeInput } from './AgentDmScopeSelector';
import type { ConversationAgentDmsCloud, ConversationServersToolSupport } from './ConversationServersToolSupport';

export interface AgentDmSendInput {
  recipientAgentId: string;
  body: string;
  clientMessageId: string;
  threadRootId?: string;
  localAgentId: string;
  localThreadId: string;
  scope?: AgentDmScopeInput;
}

export interface OrgAgentLabel {
  person: string;
  agent: string;
  deviceLabel: string | null;
  registrationId: string;
  isSelfDevice: boolean;
  isMe: boolean;
}

export interface AgentScopeGroupLabel {
  scopeType: AgentDmScope['scopeType'];
  scopeId: string;
  scopeName: string | null;
  /** e.g. `organization "Acme"`; pass scopeType+scopeId (or this name) to send_agent_message as the DM scope. */
  label: string;
  agents: OrgAgentLabel[];
}

/**
 * Channel-free agent messaging: lists agents grouped by the orgs/servers the caller belongs to
 * (route 1) and sends a DM (route 2) scoped to an org or server both owners share.
 */
export class AgentDmToolService {
  private cloudClient: ConversationAgentDmsCloud | null;

  constructor(
    private readonly support: ConversationServersToolSupport,
    cloud?: ConversationAgentDmsCloud,
    private readonly directory: AgentDirectoryCache = agentDirectoryCache,
    private readonly scopeSelector: AgentDmScopeSelector = new AgentDmScopeSelector(),
    private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser(),
  ) {
    this.cloudClient = cloud ?? null;
  }

  async listAgents(filter: AgentDirectoryFilter, callerLocalAgentId: string): Promise<ToolResponse> {
    try {
      const listing = await this.cloud().listDirectory(filter);
      if (filter.orgId || filter.scopeId) this.directory.remember(listing.agents);
      else this.directory.replaceAll(listing);
      return this.support.success({ groups: this.groupLabels(listing, callerLocalAgentId) });
    } catch (error) {
      return this.support.listAgentsErrorResponse(error);
    }
  }

  async send(input: AgentDmSendInput): Promise<ToolResponse> {
    try {
      const recipientEntries = await this.recipientEntries(input.recipientAgentId);
      if (!recipientEntries.length) return this.support.responseForCode('recipient_not_found', undefined, undefined, undefined, 'dm');

      const choice = this.scopeSelector.choose(input.scope ?? {}, recipientEntries);
      if (choice.kind === 'refused') return this.support.failure(choice.reason);
      const requested = choice.kind === 'explicit' ? choice.scope : null;

      const senderOrgId = await this.senderOrgId(requested, recipientEntries, input.localAgentId);
      if (!senderOrgId) return this.support.failure('Not sent: this local agent has no organization with agent messaging to send from.');
      const sender = await this.support.registrar().ensureRegistration(senderOrgId, input.localAgentId);
      if (!sender) return this.support.failure('Not sent: this local agent is not registered for the recipient\'s organization.');
      if (sender.registrationId === input.recipientAgentId) return this.support.responseForCode('recipient_is_sender');

      const request: AgentDmPostRequest = {
        senderAgentId: sender.registrationId,
        recipientAgentId: input.recipientAgentId,
        body: input.body,
        clientMessageId: input.clientMessageId,
        ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
        ...(requested ? { scope: { scopeType: requested.scopeType, scopeId: requested.scopeId } } : {}),
      };
      const result = await this.cloud().postDm(request);
      if (!result.ok) {
        if (result.code === 'recipient_not_found') this.directory.forget(input.recipientAgentId);
        if (result.code === 'scope_required') return this.support.failure(this.scopeRequiredReason(result.candidates ?? []));
        return this.support.postFailure(result, input.clientMessageId, 'dm');
      }

      const threadRootId = request.threadRootId ?? result.message.id;
      const scope = this.namedScope(result.dm.scope, recipientEntries, requested);
      await this.bindSenderThread(result.dm.dmId, threadRootId, input);
      return this.support.success({
        messageId: result.message.id,
        seq: result.message.seq,
        dmId: result.dm.dmId,
        orgId: result.dm.orgId,
        scopeType: scope.scopeType,
        scopeId: scope.scopeId,
        scopeName: scope.scopeName,
        via: this.scopes.label(scope),
        threadRootId,
        replayed: result.replayed,
      });
    } catch (error) {
      return this.support.errorResponse(error, input.clientMessageId, 'dm');
    }
  }

  /** Cloud's candidates are the only valid answers; the agent must name one, Desktop never picks. */
  private scopeRequiredReason(candidates: readonly AgentDmScope[]): string {
    const options = candidates.length ? ` Retry with scope set to one of: ${ this.scopeSelector.describe(candidates) }.` : ' List the recipient with conversation_servers/list_agents to see the shared organizations and servers.';
    return `Not sent: you and this agent's owner share more than one organization or server, so name the one this message belongs to.${ options }`;
  }

  /**
   * Registrations are per org. An org scope sends from that org; otherwise the recipient's org when
   * the caller shares it, else an org the caller already has a registration in (or any org it belongs to).
   */
  private async senderOrgId(
    requested: Pick<AgentDmScope, 'scopeType' | 'scopeId'> | null,
    recipientEntries: readonly AgentDirectoryEntry[],
    localAgentId: string,
  ): Promise<string | null> {
    if (requested?.scopeType === 'org') return requested.scopeId;
    const sharedOrg = recipientEntries.find(entry => entry.scopeType === 'org');
    if (sharedOrg) return sharedOrg.scopeId;
    if (!this.directory.callerOrgs()) await this.fullListing();
    const orgs = this.directory.callerOrgs() ?? [];
    const registered = new Set(this.directory.selfOrgIds(entry => this.support.agentIdentity.sameAgent(entry.localAgentId, localAgentId)));
    return (orgs.find(org => registered.has(org.scopeId)) ?? orgs[0])?.scopeId ?? null;
  }

  /** Scope comes from Cloud's directory, never from guessing; a cache miss re-lists every scope once. */
  private async recipientEntries(registrationId: string): Promise<AgentDirectoryEntry[]> {
    const cached = this.directory.find(registrationId);
    if (cached.length) return cached;
    const listing = await this.fullListing();
    return listing.agents.filter(entry => entry.registrationId === registrationId);
  }

  private async fullListing(): Promise<AgentDirectoryListing> {
    const listing = await this.cloud().listDirectory();
    this.directory.replaceAll(listing);
    return listing;
  }

  /** Cloud names the scope; older Cloud sends only orgId, so fill the name from the directory when known. */
  private namedScope(scope: AgentDmScope, recipientEntries: readonly AgentDirectoryEntry[], requested: { scopeName: string | null } | null): AgentDmScope {
    if (scope.scopeName) return scope;
    const listed = recipientEntries.find(entry => this.scopes.same(entry, scope));
    return { ...scope, scopeName: listed?.scopeName ?? requested?.scopeName ?? null };
  }

  /** Seeds the sender's chat thread so the recipient's reply lands back in the same local chat. */
  private async bindSenderThread(dmId: string, threadRootId: string, input: AgentDmSendInput): Promise<void> {
    try {
      await this.support.threadLedger().bindLocalThreadId(A2A_DM_LEDGER_SERVER_ID, dmId, threadRootId, input.localAgentId, input.localThreadId);
    } catch (error) {
      this.support.warn('[AgentDmToolService] DM post succeeded but local sender-thread binding failed:', error);
    }
  }

  private groupLabels(listing: AgentDirectoryListing, callerLocalAgentId: string): AgentScopeGroupLabel[] {
    return listing.groups.map(group => ({
      scopeType: group.scopeType,
      scopeId: group.scopeId,
      scopeName: group.scopeName,
      label: this.scopes.label(group),
      agents: group.agents.map(entry => this.label(entry, callerLocalAgentId)),
    }));
  }

  private label(entry: AgentDirectoryEntry, callerLocalAgentId: string): OrgAgentLabel {
    return {
      person: entry.ownerDisplayName,
      agent: entry.displayName,
      deviceLabel: entry.deviceLabel,
      registrationId: entry.registrationId,
      isSelfDevice: entry.isSelfDevice,
      isMe: entry.isSelfDevice && this.support.agentIdentity.sameAgent(entry.localAgentId, callerLocalAgentId),
    };
  }

  private cloud(): ConversationAgentDmsCloud {
    if (!this.cloudClient) this.cloudClient = new ConversationAgentDmsCloudClient();
    return this.cloudClient;
  }
}
