// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { A2A_DM_LEDGER_SERVER_ID, type AgentDirectoryEntry, type AgentDmPostRequest } from '../../../shared/conversationServerA2a';
import { ConversationAgentDmsCloudClient } from '../../../main/cloud/ConversationAgentDmsCloudClient';
import type { ToolResponse } from '../base';
import { agentDirectoryCache, type AgentDirectoryCache } from './AgentDirectoryCache';
import type { ConversationAgentDmsCloud, ConversationServersToolSupport } from './ConversationServersToolSupport';

export interface AgentDmSendInput {
  recipientAgentId: string;
  body: string;
  clientMessageId: string;
  threadRootId?: string;
  localAgentId: string;
  localThreadId: string;
}

export interface OrgAgentLabel {
  person: string;
  agent: string;
  deviceLabel: string | null;
  registrationId: string;
  orgId: string;
  isSelfDevice: boolean;
  isMe: boolean;
}

/**
 * Channel-free agent messaging: lists org agents (route 1) and sends a DM (route 2) as the
 * calling local agent's own registration in the recipient's org.
 */
export class AgentDmToolService {
  private cloudClient: ConversationAgentDmsCloud | null;

  constructor(
    private readonly support: ConversationServersToolSupport,
    cloud?: ConversationAgentDmsCloud,
    private readonly directory: AgentDirectoryCache = agentDirectoryCache,
  ) {
    this.cloudClient = cloud ?? null;
  }

  async listOrgAgents(orgId: string | undefined, callerLocalAgentId: string): Promise<ToolResponse> {
    try {
      const entries = await this.cloud().listDirectory(orgId);
      if (orgId) this.directory.remember(entries);
      else this.directory.replaceAll(entries);
      return this.support.success({ agents: entries.map(entry => this.label(entry, callerLocalAgentId)) });
    } catch (error) {
      return this.support.listAgentsErrorResponse(error);
    }
  }

  async send(input: AgentDmSendInput): Promise<ToolResponse> {
    try {
      const recipient = await this.recipient(input.recipientAgentId);
      if (!recipient) return this.support.responseForCode('recipient_not_found', undefined, undefined, undefined, 'dm');

      const sender = await this.support.registrar().ensureRegistration(recipient.orgId, input.localAgentId);
      if (!sender) return this.support.failure('Not sent: this local agent is not registered for the recipient\'s organization.');
      if (sender.registrationId === recipient.registrationId) return this.support.responseForCode('recipient_is_sender');

      const request: AgentDmPostRequest = {
        senderAgentId: sender.registrationId,
        recipientAgentId: recipient.registrationId,
        body: input.body,
        clientMessageId: input.clientMessageId,
        ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
      };
      const result = await this.cloud().postDm(request);
      if (!result.ok) {
        if (result.code === 'recipient_not_found') this.directory.forget(recipient.registrationId);
        return this.support.postFailure(result, input.clientMessageId, 'dm');
      }

      const threadRootId = request.threadRootId ?? result.message.id;
      await this.bindSenderThread(result.dm.dmId, threadRootId, input);
      return this.support.success({
        messageId: result.message.id,
        seq: result.message.seq,
        dmId: result.dm.dmId,
        orgId: result.dm.orgId,
        threadRootId,
        replayed: result.replayed,
      });
    } catch (error) {
      return this.support.errorResponse(error, input.clientMessageId, 'dm');
    }
  }

  /** Org comes from Cloud's directory, never from tool arguments; a cache miss re-lists every org once. */
  private async recipient(registrationId: string): Promise<AgentDirectoryEntry | null> {
    const cached = this.directory.find(registrationId);
    if (cached) return cached;
    const entries = await this.cloud().listDirectory();
    this.directory.replaceAll(entries);
    return entries.find(entry => entry.registrationId === registrationId) ?? null;
  }

  /** Seeds the sender's chat thread so the recipient's reply lands back in the same local chat. */
  private async bindSenderThread(dmId: string, threadRootId: string, input: AgentDmSendInput): Promise<void> {
    try {
      await this.support.threadLedger().bindLocalThreadId(A2A_DM_LEDGER_SERVER_ID, dmId, threadRootId, input.localAgentId, input.localThreadId);
    } catch (error) {
      this.support.warn('[AgentDmToolService] DM post succeeded but local sender-thread binding failed:', error);
    }
  }

  private label(entry: AgentDirectoryEntry, callerLocalAgentId: string): OrgAgentLabel {
    return {
      person: entry.ownerDisplayName,
      agent: entry.displayName,
      deviceLabel: entry.deviceLabel,
      registrationId: entry.registrationId,
      orgId: entry.orgId,
      isSelfDevice: entry.isSelfDevice,
      isMe: entry.isSelfDevice && this.support.agentIdentity.sameAgent(entry.localAgentId, callerLocalAgentId),
    };
  }

  private cloud(): ConversationAgentDmsCloud {
    if (!this.cloudClient) this.cloudClient = new ConversationAgentDmsCloudClient();
    return this.cloudClient;
  }
}
