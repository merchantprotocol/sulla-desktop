// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { reactive } from 'vue';
import type { ConversationChannelCreated, ConversationChannelCreateInput } from '../../shared/conversationChannelAdminContract';
import type { ChannelAgent } from '../../shared/conversationServerA2a';
import { DirectoryPersonNormalizer } from './DirectoryPersonNormalizer';
import type { ConversationNamedPerson } from './ConversationMemberNames';
import { ConversationServersData, type ConversationChannel, type ConversationServer, type ConversationServerMember, type NotificationLevel } from './ConversationServersData';
import type { ConversationOrganization, ConversationServersIpc, ConversationUnreadRow } from './ConversationServersIpc';
import { OrgConversationFailureClassifier } from './OrgConversationsData';
import type { CreateConversationServerRequest } from './components/CreateConversationServerDialog.types';
import type { ConversationServerProfileSaveOutcome } from '../../shared/conversationServerProfileContract';
import { ConversationRoleNormalizer } from './ConversationRoleNormalizer';

export interface ConversationChannelCreator { createChannel(input: ConversationChannelCreateInput): Promise<ConversationChannelCreated> }

export interface ConversationServersState {
  organizations: ConversationOrganization[];
  servers: ConversationServer[];
  selectedServerId: string;
  selectedChannelId: string;
  channels: ConversationChannel[];
  members: ConversationServerMember[];
  /** Directory people for the selected server's organization (with roles); empty for public servers. */
  people: ConversationNamedPerson[];
  unreadByChannel: Record<string, ConversationUnreadRow>;
  /** Registered agents in the selected channel (conversation-servers:channel-agents). */
  agents: ChannelAgent[];
  loading: boolean;
  error: string;
  /** A server or channel that vanished while open (deleted, or you were removed). */
  notice: string;
  creatingServer: boolean;
  createServerError: string;
  creatingChannel: boolean;
  createChannelError: string;
}

/**
 * Owns the server rail, the selected server's channels, members, notification preferences and unread
 * counts, and the create flows. Moved unchanged in behaviour from the replaced ConversationServersPanel:
 * every load is versioned, and a response that a newer selection or org switch overtook writes nothing.
 */
export class ConversationServersController {
  readonly state: ConversationServersState = reactive({
    organizations: [], servers: [], selectedServerId: '', selectedChannelId: '', channels: [], members: [], people: [],
    unreadByChannel: {}, agents: [], loading: false, error: '', notice: '', creatingServer: false, createServerError: '', creatingChannel: false, createChannelError: '',
  });

  private readonly domain = new ConversationServersData();
  private readonly normalizer = new DirectoryPersonNormalizer();
  private latestLoad = 0;
  private latestAgents = 0;
  private inboxOrgId = '';
  private started = false;
  private inboxPeople: readonly ConversationNamedPerson[] = [];
  private readonly roles = new ConversationRoleNormalizer();

  constructor(
    private readonly ipc: ConversationServersIpc,
    private readonly channelCreator: ConversationChannelCreator,
    private readonly failures: OrgConversationFailureClassifier = new OrgConversationFailureClassifier(),
  ) {}

  get server(): ConversationServer | undefined { return this.state.servers.find(item => item.id === this.state.selectedServerId); }
  get channel(): ConversationChannel | undefined { return this.state.channels.find(item => item.id === this.state.selectedChannelId); }

  canManage(currentUserId: string): boolean {
    const server = this.server;
    if (!currentUserId || !server) return false;
    return server.ownerUserId === currentUserId
      || this.state.members.some(member => member.userId === currentUserId && this.roles.canManage(member.role))
      || this.state.people.some(person => person.userId === currentUserId && this.roles.canManage(person.role));
  }

  /** The inbox org and its people. A switch clears every server/channel/member value before the next render. */
  setInboxContext(orgId: string, people: readonly ConversationNamedPerson[]): void {
    this.inboxPeople = people;
    // The first call always loads: public servers fill the rail even before (or without) an organization.
    if (this.started && orgId === this.inboxOrgId) {
      // A same-org directory refresh updates the open org server's names without reloading its channels.
      if (this.server?.orgId === orgId) this.state.people = people.map(person => ({ ...person }));
      return;
    }
    this.started = true;
    this.inboxOrgId = orgId;
    this.clearSelection();
    this.state.servers = [];
    void this.load();
  }

  async load(): Promise<void> {
    const loadId = ++this.latestLoad;
    const selectedServerId = this.state.selectedServerId;
    const selectedChannelId = this.state.selectedChannelId;
    this.state.loading = true;
    this.state.error = '';
    try {
      const orgs = await this.ipc.organizations();
      const [publicServers, ...orgServers] = await Promise.all([this.ipc.servers(), ...orgs.map(org => this.ipc.servers(org.orgId))]);
      // The rail stays independent from the selection: opening DMs mid-request must not discard the only response that fills it.
      if (loadId !== this.latestLoad) return;
      this.state.organizations = orgs;
      const all = [...publicServers, ...orgServers.flat()].map(server => this.domain.withCheckedProfile(server));
      this.state.servers = all.filter((item, index) => all.findIndex(other => other.id === item.id) === index);
      const selected = this.state.servers.find(item => item.id === selectedServerId);
      if (!selected) {
        if (selectedServerId) this.state.notice = 'This server is no longer available to you.';
        this.clearSelection();
        return;
      }
      const [channels, members] = await Promise.all([this.ipc.channels(selectedServerId), this.ipc.members(selectedServerId)]);
      const people = await this.peopleFor(selected);
      if (loadId !== this.latestLoad || this.state.selectedServerId !== selectedServerId) return;
      const withPreferences = await Promise.all(channels.map(item => this.withPreference(selected, item)));
      if (loadId !== this.latestLoad || this.state.selectedServerId !== selectedServerId) return;
      if (selected.orgId && selected.orgId === this.inboxOrgId) this.state.people = this.inboxPeople.map(person => ({ ...person }));
      else if (people) this.state.people = people;
      this.state.channels = withPreferences;
      this.state.members = members;
      if (!withPreferences.some(item => item.id === this.state.selectedChannelId)) {
        if (selectedChannelId && this.state.selectedChannelId === selectedChannelId) this.state.notice = 'This channel was deleted or you no longer have access to it.';
        this.state.selectedChannelId = withPreferences[0]?.id ?? '';
      }
      await this.loadUnread(selectedServerId);
    } catch (cause) {
      if (loadId === this.latestLoad) this.state.error = this.loadError(cause);
    } finally {
      if (loadId === this.latestLoad) this.state.loading = false;
    }
  }

  async loadUnread(serverId = this.state.selectedServerId): Promise<void> {
    if (!serverId) return;
    try {
      const result = await this.ipc.unread(serverId);
      if (this.state.selectedServerId === serverId) {
        this.state.unreadByChannel = Object.fromEntries((result.channels ?? []).filter(item => item.channelId).map(item => [item.channelId as string, item]));
      }
    } catch { /* The channel list stays usable while unread counts are unavailable. */ }
  }

  selectServer(serverId: string): void {
    if (this.state.selectedServerId === serverId) return;
    this.clearSelection();
    this.state.selectedServerId = serverId;
    void this.load();
  }

  selectChannel(channelId: string): void {
    if (this.state.channels.some(item => item.id === channelId)) this.state.selectedChannelId = channelId;
  }

  /** Loads the selected channel's agent roster; a failure leaves the rail without an agents group. */
  async loadChannelAgents(): Promise<void> {
    const request = ++this.latestAgents;
    const serverId = this.state.selectedServerId, channelId = this.state.selectedChannelId;
    this.state.agents = [];
    if (!serverId || !channelId) return;
    try {
      const agents = await this.ipc.channelAgents(serverId, channelId);
      if (request === this.latestAgents) this.state.agents = agents;
    } catch { /* The member rail still renders people when the roster can't be read. */ }
  }

  showHome(): void { this.clearSelection(); }

  dismissNotice(): void { this.state.notice = ''; }

  /**
   * Creates a server and opens it. Returns true when the dialog may close. `profileNotice` turns Cloud's
   * profile outcome into the notice shown on the new server (empty when the profile was saved or not applicable).
   */
  async createServer(request: CreateConversationServerRequest, profileNotice: (outcome?: ConversationServerProfileSaveOutcome) => string = () => ''): Promise<boolean> {
    if (this.state.creatingServer) return false;
    this.state.creatingServer = true;
    this.state.createServerError = '';
    try {
      const result = await this.ipc.createServer(request);
      const created = 'id' in result ? result : result.server;
      const outcome = 'profile' in result ? result.profile : undefined;
      await this.load();
      if (created?.id) this.selectServer(created.id);
      const notice = profileNotice(outcome);
      if (notice) this.state.notice = notice;
      return true;
    } catch (cause) {
      this.state.createServerError = cause instanceof Error && cause.message ? cause.message : 'Could not create the server.';
      return false;
    } finally {
      this.state.creatingServer = false;
    }
  }

  /** Creates a channel in the selected server and opens it. Returns true when the dialog may close. */
  async createChannel(input: ConversationChannelCreateInput, currentUserId: string): Promise<boolean> {
    const serverId = this.state.selectedServerId;
    if (this.state.creatingChannel || !serverId || input.serverId !== serverId || !this.canManage(currentUserId)) return false;
    this.state.creatingChannel = true;
    this.state.createChannelError = '';
    try {
      const created = await this.channelCreator.createChannel(input);
      if (this.state.selectedServerId !== serverId || created.serverId !== serverId) return true;
      this.state.selectedChannelId = created.id;
      await this.load();
      return true;
    } catch (cause) {
      this.state.createChannelError = cause instanceof Error && cause.message ? cause.message : 'Could not create the channel.';
      return false;
    } finally {
      this.state.creatingChannel = false;
    }
  }

  async setServerDefault(level: NotificationLevel, currentUserId: string): Promise<void> {
    const server = this.server;
    if (!server || !this.canManage(currentUserId)) return;
    await this.write(() => this.ipc.setServerDefault(server.id, level), 'Could not update server notifications');
  }

  async setChannelNotification(channelId: string, level: NotificationLevel | null): Promise<void> {
    const server = this.server;
    const target = this.state.channels.find(item => item.id === channelId);
    if (!server || !target || target.notificationAvailable === false) return;
    await this.write(() => this.ipc.setChannelNotification(server.id, target.id, level), 'Could not update notifications');
  }

  async setChannelOverride(channelId: string, level: NotificationLevel | null, currentUserId: string): Promise<void> {
    const server = this.server;
    if (!server || !this.state.channels.some(item => item.id === channelId) || !this.canManage(currentUserId)) return;
    await this.write(() => this.ipc.setChannelOverride(server.id, channelId, level), 'Could not update channel notification default');
  }

  dispose(): void {
    this.latestLoad += 1;
    this.latestAgents += 1;
  }

  private async write(action: () => Promise<void>, failure: string): Promise<void> {
    try {
      await action();
      await this.load();
    } catch (cause) {
      this.state.error = cause instanceof Error && cause.message ? cause.message : failure;
    }
  }

  private async peopleFor(server: ConversationServer): Promise<ConversationNamedPerson[] | undefined> {
    if (!server.orgId) return [];
    if (server.orgId === this.inboxOrgId) return this.inboxPeople.map(person => ({ ...person }));
    const [directory, memberships] = await Promise.all([
      this.ipc.directory(server.orgId).then(value => ({ ok: true as const, value }), cause => ({ ok: false as const, cause })),
      this.ipc.memberships(server.orgId).then(value => ({ ok: true as const, value }), cause => ({ ok: false as const, cause })),
    ]);
    if ((!directory.ok && this.failures.isAuthorizationDenied(directory.cause))
      || (!memberships.ok && this.failures.isAuthorizationDenied(memberships.cause))) return [];
    if (!directory.ok && !memberships.ok) return undefined;
    const membershipRows = memberships.ok ? memberships.value.memberships ?? [] : [];
    const rawPeople = directory.ok
      ? (directory.value.directory?.people ?? []).filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
      : [];
    return this.normalizer.withRoles(rawPeople, membershipRows)
      .map(person => ({ userId: person.userId, displayName: person.displayName, role: person.role }));
  }

  private async withPreference(server: ConversationServer, item: ConversationChannel): Promise<ConversationChannel> {
    try {
      const preference = await this.ipc.channelPreference(server.id, item.id);
      return {
        ...item,
        notificationLevel: this.domain.effectiveLevel(server, { ...item, notificationOverride: preference.channelOverride ?? undefined }, preference.preference ?? undefined),
        notificationOverride: preference.channelOverride ?? undefined,
        notificationPreference: preference.preference ?? undefined,
        notificationAvailable: true,
      };
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('(404)') && server.visibility === 'public') {
        return { ...item, notificationLevel: this.domain.effectiveLevel(server, item), notificationAvailable: false };
      }
      throw cause;
    }
  }

  private loadError(cause: unknown): string {
    const publicServer = this.state.servers.find(item => item.id === this.state.selectedServerId && item.visibility === 'public');
    const message = cause instanceof Error ? cause.message : '';
    return publicServer && /\((403|404)\)/u.test(message) ? 'Membership is required to open this public server.' : message || 'Could not load servers';
  }

  private clearSelection(): void {
    this.state.selectedServerId = '';
    this.state.selectedChannelId = '';
    this.state.channels = [];
    this.state.members = [];
    this.state.people = [];
    this.state.unreadByChannel = {};
    this.state.agents = [];
    this.latestAgents += 1;
  }
}
