// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MessageEnvelope, ParticipantAddress } from '@sulla/domain';
import Logging from '@pkg/utils/logging';
import { ConversationServersCloudClient } from './ConversationServersCloudClient';
import { ConversationServerProfileCloudClient } from './ConversationServerProfileCloudClient';
import { ConversationServerProfileRules, type ConversationServerProfileUpdateResult } from '../shared/conversationServerProfileContract';
import { ConversationChannelInteractionsCloudClient } from './ConversationChannelInteractionsCloudClient';
import { ConversationChannelAdminCloudClient } from './ConversationChannelAdminCloudClient';
import { ConversationChannelRefValidator } from './ConversationChannelRefValidator';
import type { ConversationChannelCreateInput } from '../shared/conversationChannelAdminContract';
import type { ChannelAgent } from '../shared/conversationServerA2a';
import type {
  ConversationChannelMessagesRequest,
  ConversationChannelPinRequest,
  ConversationChannelReactionRequest,
  ConversationChannelReplyRequest,
  ConversationChannelThreadRequest,
} from '../shared/conversationChannelContract';
import { OrgMembershipsCloudClient } from './OrgMembershipsCloudClient';
import type { IpcController, IpcRegistrar } from './ipc/IpcController';
import { TeamInvitationsCloudClient } from './TeamInvitationsCloudClient';
import type { ConversationInboxLiveEventBridge } from './cloud/ConversationInboxLiveEventBridge';

export interface OrgConversationsBackend {
  memberOrganizations(): Promise<readonly { orgId: string; name: string; slug?: string; memberCount: number }[]>;
  loadOrgDirectory(org?: string): Promise<{ membership: { orgId: string; name: string }; directory: { people: readonly unknown[] } }>;
  loadOrgInboxMessages(org?: string): Promise<{ membership: { orgId: string; name: string }; messages: readonly MessageEnvelope[] }>;
  orgMessagingParticipant(org?: string): Promise<{ membership: { orgId: string; name: string }; userId: string }>;
  startOrgConversation(request: { conversationId: string; kind: 'direct' | 'group' | 'agent_thread'; participantUserIds: readonly string[] }, org?: string): Promise<{ membership: { orgId: string; name: string }; conversationId: string }>;
  contactRequests(org?: string): Promise<readonly MessageEnvelope['data'][]>;
  sendOrgMessage(envelope: MessageEnvelope, org?: string): Promise<void>;
}

/** Renderer bridge to the authenticated, org-pinned messaging fleet. */
export class OrgConversationsIpcController implements IpcController {
  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly backend: () => OrgConversationsBackend,
    private readonly memberships: Pick<OrgMembershipsCloudClient, 'list'> = new OrgMembershipsCloudClient(),
    private readonly invitations: Pick<TeamInvitationsCloudClient, 'listPending'> = new TeamInvitationsCloudClient(),
    private readonly servers: Pick<ConversationServersCloudClient, 'list' | 'listJoined' | 'channels' | 'members' | 'channelPreference' | 'setServerDefault' | 'setChannelPreference' | 'setChannelOverride' | 'messages' | 'sendMessage' | 'markRead' | 'unread' | 'listChannelAgents'> = new ConversationServersCloudClient(),
    private readonly interactions: Pick<ConversationChannelInteractionsCloudClient, 'capabilities' | 'messagesFull' | 'listThread' | 'postReply' | 'addReaction' | 'removeReaction' | 'pin' | 'unpin'> = new ConversationChannelInteractionsCloudClient(),
    private readonly channelAdmin: Pick<ConversationChannelAdminCloudClient, 'createChannel'> = new ConversationChannelAdminCloudClient(
      undefined,
      Logging.background,
    ),
    private readonly channelRefs: ConversationChannelRefValidator = new ConversationChannelRefValidator(),
    private readonly profiles: Pick<ConversationServerProfileCloudClient, 'create' | 'update' | 'profileSupport'> = new ConversationServerProfileCloudClient(),
    private readonly profileRules: ConversationServerProfileRules = new ConversationServerProfileRules(),
    private readonly inboxLiveEvents?: Pick<ConversationInboxLiveEventBridge, 'beginInboxRead' | 'completeAuthorizedInboxRead' | 'abandonInboxRead' | 'rejectUnauthorizedInboxRead' | 'unsubscribe'>,
  ) {}

  private async inboxLiveEventBridge(): Promise<Pick<ConversationInboxLiveEventBridge, 'beginInboxRead' | 'completeAuthorizedInboxRead' | 'abandonInboxRead' | 'rejectUnauthorizedInboxRead' | 'unsubscribe'>> {
    return this.inboxLiveEvents ?? (await import('./cloud/liveEventsClient')).conversationInboxLiveEventBridge;
  }

  private isDefinitiveInboxAuthorizationDenial(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    if (error.name === 'OrgMembershipRequiredError') return true;
    return /(?:Cloud|Server) org messaging request failed \((?:401|403)\)$/.test(error.message)
      || /Could not list Sulla Cloud organizations \((?:401|403)\)$/.test(error.message);
  }

  /** Org roles and invitations are keyed by the org id, which the backend resolves for the requested org. */
  private async orgIdOf(org?: string): Promise<string> {
    const { membership } = await this.backend().orgMessagingParticipant(org);
    return membership.orgId;
  }

  private notifyServersChanged(): void {
    void import('./cloud/liveEventsClient').then(({ conversationServersLiveEventBridge }) => conversationServersLiveEventBridge.notifyServersChanged()).catch(() => undefined);
  }

  register(): void {
    // The rail: an organization's server with orgId, otherwise only the public servers the viewer has joined.
    this.ipc.handle('conversation-servers:list', (_event, orgId?: string) => orgId ? this.servers.list(orgId) : this.servers.listJoined());
    this.ipc.handle('conversation-servers:create', async(_event, input: unknown) => {
      // The renderer is untrusted: only the exact fields the profile rules accept ever reach Cloud.
      const request = this.profileRules.parseCreate(input);
      if (!request) throw new Error('Check the server details and try again.');
      const created = await this.profiles.create(request);
      this.notifyServersChanged();
      return created;
    });
    this.ipc.handle('conversation-servers:profile-support', async() => {
      const status = await this.profiles.profileSupport();
      return { supported: status === 'supported', status };
    });
    this.ipc.handle('conversation-servers:update-profile', async(_event, input: unknown): Promise<ConversationServerProfileUpdateResult> => {
      // Cloud decides owner/admin; the renderer's role check only hides the editor.
      const request = this.profileRules.parseUpdate(input);
      if (!request) return { ok: false, code: 'invalid' };
      const result = await this.profiles.update(request);
      if (result.ok) this.notifyServersChanged();
      return result;
    });
    this.ipc.handle('conversation-servers:create-channel', (_event, input: ConversationChannelCreateInput) => this.channelAdmin.createChannel(input));
    this.ipc.handle('conversation-servers:channels', (_event, serverId: string) => this.servers.channels(serverId));
    this.ipc.handle('conversation-servers:members', (_event, serverId: string) => this.servers.members(serverId));
    this.ipc.handle('conversation-servers:channel-agents', async(_event, input: unknown): Promise<ChannelAgent[]> => {
      const { serverId, channelId } = this.channelRefs.parse(input);
      return this.servers.listChannelAgents(serverId, channelId);
    });
    this.ipc.handle('conversation-servers:channel-preference', (_event, input: { serverId: string; channelId: string }) => this.servers.channelPreference(input.serverId, input.channelId));
    this.ipc.handle('conversation-servers:set-default', (_event, input: { serverId: string; level: 'all' | 'mentions' | 'nothing' }) => this.servers.setServerDefault(input.serverId, input.level));
    this.ipc.handle('conversation-servers:set-channel-notification', (_event, input: { serverId: string; channelId: string; level: 'all' | 'mentions' | 'nothing' | null }) => this.servers.setChannelPreference(input.serverId, input.channelId, input.level));
    this.ipc.handle('conversation-servers:set-channel-override', (_event, input: { serverId: string; channelId: string; level: 'all' | 'mentions' | 'nothing' | null }) => this.servers.setChannelOverride(input.serverId, input.channelId, input.level));
    this.ipc.handle('conversation-servers:messages', (_event, input: { serverId: string; channelId: string; before?: number }) => this.servers.messages(input.serverId, input.channelId, input.before));
    this.ipc.handle('conversation-servers:send-message', (_event, input: { serverId: string; channelId: string; body: string }) => this.servers.sendMessage(input.serverId, input.channelId, input.body));
    this.ipc.handle('conversation-servers:read', (_event, input: { serverId: string; channelId: string; seq: number }) => this.servers.markRead(input.serverId, input.channelId, input.seq));
    this.ipc.handle('conversation-servers:unread', (_event, serverId: string) => this.servers.unread(serverId));
    this.ipc.handle('conversation-servers:capabilities', (_event, orgId: string) => this.interactions.capabilities(orgId));
    this.ipc.handle('conversation-servers:messages-full', (_event, input: ConversationChannelMessagesRequest) => this.interactions.messagesFull(input));
    this.ipc.handle('conversation-servers:thread', (_event, input: ConversationChannelThreadRequest) => this.interactions.listThread(input));
    this.ipc.handle('conversation-servers:reply', (_event, input: ConversationChannelReplyRequest) => this.interactions.postReply(input));
    this.ipc.handle('conversation-servers:add-reaction', (_event, input: ConversationChannelReactionRequest) => this.interactions.addReaction(input));
    this.ipc.handle('conversation-servers:remove-reaction', (_event, input: ConversationChannelReactionRequest) => this.interactions.removeReaction(input));
    this.ipc.handle('conversation-servers:pin', (_event, input: ConversationChannelPinRequest) => this.interactions.pin(input));
    this.ipc.handle('conversation-servers:unpin', (_event, input: ConversationChannelPinRequest) => this.interactions.unpin(input));
    this.ipc.handle('org-conversations:organizations', () => this.backend().memberOrganizations());
    this.ipc.handle('org-conversations:directory', (_event, org?: string) => this.backend().loadOrgDirectory(org));
    this.ipc.handle('org-conversations:inbox', async(event, org?: string) => {
      const bridge = await this.inboxLiveEventBridge();
      const revision = bridge.beginInboxRead(event.sender, org);
      try {
        const result = await this.backend().loadOrgInboxMessages(org);
        const messages = result.messages.map(message => message.data);
        const refreshAfterRead = bridge.completeAuthorizedInboxRead(event.sender, revision, result.membership.orgId);
        return { membership: result.membership, messages, refreshAfterRead };
      } catch (error) {
        if (this.isDefinitiveInboxAuthorizationDenial(error)) bridge.rejectUnauthorizedInboxRead(event.sender, revision, org);
        else bridge.abandonInboxRead(event.sender, revision);
        throw error;
      }
    });
    this.ipc.handle('org-conversations:inbox-live-events:unsubscribe', async(event) => {
      (await this.inboxLiveEventBridge()).unsubscribe(event.sender);
    });
    this.ipc.handle('org-conversations:memberships', async (_event, org?: string) => ({ memberships: await this.memberships.list(await this.orgIdOf(org)) }));
    this.ipc.handle('org-conversations:invitations', async (_event, org?: string) => ({ invitations: await this.invitations.listPending(await this.orgIdOf(org)) }));
    this.ipc.handle('org-conversations:participant', (_event, org?: string) => this.backend().orgMessagingParticipant(org));
    this.ipc.handle('org-conversations:contact-requests', async (_event, org?: string) => ({ requests: await this.backend().contactRequests(org) }));
    this.ipc.handle('org-conversations:start', (_event, request: { orgId: string; participantUserIds: string[]; kind?: 'direct' | 'group' | 'agent_thread' }) => {
      const participantUserIds = [...new Set((request.participantUserIds ?? []).filter(id => typeof id === 'string' && id.trim()))];
      return this.backend().startOrgConversation({
        conversationId: `cv_${crypto.randomUUID()}`,
        kind: request.kind ?? (participantUserIds.length > 2 ? 'group' : 'direct'),
        participantUserIds,
      }, request.orgId);
    });
    this.ipc.handle('org-conversations:send', async (_event, input: { orgId: string; conversationId: string; toUserIds: string[]; text: string }) => {
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!text) throw new Error('Message text is required');
      if (text.length > 32_000) throw new Error('Message exceeds the 32 KB limit');
      const current = this.backend();
      const { membership, userId } = await current.orgMessagingParticipant(input.orgId);
      const recipientIds = [...new Set((input.toUserIds ?? []).filter(id => typeof id === 'string' && id.trim() && id !== userId))];
      if (!recipientIds.length) throw new Error('Choose at least one organization member');
      const messageId = crypto.randomUUID();
      const envelope = MessageEnvelope.create({
        messageId,
        conversationId: input.conversationId,
        orgId: membership.orgId,
        from: ParticipantAddress.human(membership.orgId, userId),
        to: recipientIds.map(id => ParticipantAddress.human(membership.orgId, id)),
        kind: 'human', intent: 'note',
        body: { text, format: 'plain', refs: [] },
        causality: { rootId: messageId, hop: 0, clientSeq: Date.now() },
        provenance: { actingForUserId: userId, placement: 'desktop' },
        createdAt: new Date().toISOString(),
      });
      await current.sendOrgMessage(envelope, membership.orgId);
      return { messageId, message: envelope.data };
    });
  }
}
