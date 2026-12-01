// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannel, ConversationServer, ConversationServerMember, NotificationLevel } from './ConversationServersData';
import type { ChannelAgent } from '../../shared/conversationServerA2a';
import type { CreateConversationServerRequest } from './components/CreateConversationServerDialog.types';
import type { ConversationServerProfileSaveOutcome } from '../../shared/conversationServerProfileContract';

/** What create returns: Cloud's server and whether its profile fields were confirmed. */
export type ConversationServerCreated = ConversationServer | { server?: ConversationServer; profile?: ConversationServerProfileSaveOutcome };

export interface ConversationOrganization { orgId: string; name: string }
export interface ConversationChannelPreference { level: NotificationLevel; preference: NotificationLevel | null; channelOverride: NotificationLevel | null }
export interface ConversationUnreadRow { channelId?: string; unreadCount?: number; mentionCount?: number; unread?: number; mentions?: number }
export interface ConversationOrgDirectory { directory?: { people?: readonly unknown[] } }
export interface ConversationOrgMemberships { memberships?: readonly { userId?: unknown; role?: unknown; name?: unknown }[] }

/** Every server/channel/notification read and write the Conversations page makes, as one injectable port. */
export interface ConversationServersIpc {
  organizations(): Promise<ConversationOrganization[]>;
  servers(orgId?: string): Promise<ConversationServer[]>;
  channels(serverId: string): Promise<ConversationChannel[]>;
  members(serverId: string): Promise<ConversationServerMember[]>;
  channelAgents(serverId: string, channelId: string): Promise<ChannelAgent[]>;
  channelPreference(serverId: string, channelId: string): Promise<ConversationChannelPreference>;
  unread(serverId: string): Promise<{ channels?: ConversationUnreadRow[] }>;
  directory(orgId: string): Promise<ConversationOrgDirectory>;
  memberships(orgId: string): Promise<ConversationOrgMemberships>;
  createServer(request: CreateConversationServerRequest): Promise<ConversationServerCreated>;
  setServerDefault(serverId: string, level: NotificationLevel): Promise<void>;
  setChannelNotification(serverId: string, channelId: string, level: NotificationLevel | null): Promise<void>;
  setChannelOverride(serverId: string, channelId: string, level: NotificationLevel | null): Promise<void>;
}

type ElectronIpcRenderer = typeof import('@pkg/utils/ipcRenderer').ipcRenderer;

/** The Electron implementation: the same channels ConversationServersPanel invoked before it was replaced. */
export class DesktopConversationServersIpc implements ConversationServersIpc {
  constructor(private readonly ipc: ElectronIpcRenderer) {}

  async organizations(): Promise<ConversationOrganization[]> {
    return [...await this.ipc.invoke('org-conversations:organizations')].map(org => ({ orgId: org.orgId, name: org.name }));
  }

  servers(orgId?: string): Promise<ConversationServer[]> {
    const request = orgId === undefined ? this.ipc.invoke('conversation-servers:list') : this.ipc.invoke('conversation-servers:list', orgId);
    return request as Promise<unknown> as Promise<ConversationServer[]>;
  }

  channels(serverId: string): Promise<ConversationChannel[]> {
    return this.ipc.invoke('conversation-servers:channels', serverId) as Promise<unknown> as Promise<ConversationChannel[]>;
  }

  members(serverId: string): Promise<ConversationServerMember[]> {
    return this.ipc.invoke('conversation-servers:members', serverId);
  }

  channelAgents(serverId: string, channelId: string): Promise<ChannelAgent[]> {
    return this.ipc.invoke('conversation-servers:channel-agents', { serverId, channelId });
  }

  channelPreference(serverId: string, channelId: string): Promise<ConversationChannelPreference> {
    return this.ipc.invoke('conversation-servers:channel-preference', { serverId, channelId });
  }

  unread(serverId: string): Promise<{ channels?: ConversationUnreadRow[] }> {
    return this.ipc.invoke('conversation-servers:unread', serverId) as Promise<{ channels?: ConversationUnreadRow[] }>;
  }

  directory(orgId: string): Promise<ConversationOrgDirectory> {
    return this.ipc.invoke('org-conversations:directory', orgId);
  }

  memberships(orgId: string): Promise<ConversationOrgMemberships> {
    return this.ipc.invoke('org-conversations:memberships', orgId);
  }

  createServer(request: CreateConversationServerRequest): Promise<ConversationServerCreated> {
    return this.ipc.invoke('conversation-servers:create', request) as Promise<unknown> as Promise<ConversationServerCreated>;
  }

  async setServerDefault(serverId: string, level: NotificationLevel): Promise<void> {
    await this.ipc.invoke('conversation-servers:set-default', { serverId, level });
  }

  async setChannelNotification(serverId: string, channelId: string, level: NotificationLevel | null): Promise<void> {
    await this.ipc.invoke('conversation-servers:set-channel-notification', { serverId, channelId, level });
  }

  async setChannelOverride(serverId: string, channelId: string, level: NotificationLevel | null): Promise<void> {
    await this.ipc.invoke('conversation-servers:set-channel-override', { serverId, channelId, level });
  }
}
