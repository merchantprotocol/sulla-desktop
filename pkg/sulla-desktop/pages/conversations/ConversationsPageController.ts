// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { computed, reactive, shallowRef, watch, type ShallowRef } from 'vue';
import type { ConversationChannelCreated, ConversationChannelCreateInput } from '../../shared/conversationChannelAdminContract';
import { ConversationAgentDmGrouper } from './ConversationAgentDmGrouper';
import { ConversationAgentDmStore, type ConversationAgentDmIpc } from './ConversationAgentDmStore';
import { ConversationAgentDmViewBuilder } from './ConversationAgentDmViewBuilder';
import { ConversationChannelComposer } from './ConversationChannelComposer';
import { ConversationChannelPaneBuilder } from './ConversationChannelPaneBuilder';
import { ConversationChannelSession, type ConversationChannelSessionState } from './ConversationChannelSession';
import { ConversationDiscoveryController } from './ConversationDiscoveryController';
import type { ConversationDiscoveryGateway } from './ConversationDiscoveryGateway';
import { ConversationDmViewBuilder } from './ConversationDmViewBuilder';
import { ConversationInboxController, type ConversationInboxIpc, type ConversationTimers } from './ConversationInboxController';
import { ConversationJoinNotice } from './ConversationJoinNotice';
import { ConversationScreenStore } from './ConversationScreenStore';
import type { ConversationServerChannelViewGateway } from './ConversationServerChannelViewController';
import type { NotificationLevel } from './ConversationServersData';
import { ConversationServersController } from './ConversationServersController';
import { ConversationServerProfileController } from './ConversationServerProfileController';
import { ConversationServerPresenceHeartbeat, type ConversationServerPresenceIpc } from './ConversationServerPresenceHeartbeat';
import type { ConversationServerProfileIpc } from './ConversationServerProfileGateway';
import type { ConversationServerProfileChanges } from '../../shared/conversationServerProfileContract';
import type { ConversationServersIpc } from './ConversationServersIpc';
import { ConversationServerViewBuilder } from './ConversationServerViewBuilder';
import { ConversationViewerMembership } from './ConversationViewerMembership';
import type { OrgConversationsGateway } from './OrgConversationsData';
import type { ConversationShellLayout } from './components/ConversationShell.types';
import type { ConversationDmSection } from './components/ConversationDmSidebar.types';
import type { ConversationDialogDestination, CreateConversationServerRequest } from './components/CreateConversationServerDialog.types';
import type { CreateConversationChannelRequest } from './components/CreateConversationChannelDialog.types';

/** Everything the page talks to, so the whole page can run against fakes in tests. */
export interface ConversationsPageDeps {
  inboxGateway: OrgConversationsGateway;
  inboxIpc: ConversationInboxIpc;
  serversIpc: ConversationServersIpc;
  channelGateway: (refreshUnread: (serverId: string) => void) => ConversationServerChannelViewGateway;
  channelCreator: { createChannel(input: ConversationChannelCreateInput): Promise<ConversationChannelCreated> };
  discovery: Pick<ConversationDiscoveryGateway, 'discover' | 'join' | 'redeemInvite'>;
  profile: () => Promise<{ id: string; displayName: string } | null>;
  timers: ConversationTimers;
  /** Server profile reads/writes; without it the profile editor stays hidden. */
  serverProfiles?: ConversationServerProfileIpc;
  /** Presence lease heartbeat; without it the open server is never reported as online. */
  presence?: ConversationServerPresenceIpc;
  /** Read-only agent DMs (D14); without it no agent DMs are listed. */
  agentDms?: ConversationAgentDmIpc;
}

export type ConversationsDestination = 'home' | 'server' | 'discover';

/**
 * The one Conversations page: which destination is open (DM home, a server, Discover), the page-level
 * menus and dialogs, and the props for every approved component. All data work stays in the inbox,
 * servers, channel-session and discovery classes; this class only routes between them.
 * Create it inside a component's setup so its watchers stop with the component.
 */
export class ConversationsPageController {
  readonly store = new ConversationScreenStore();
  readonly inbox: ConversationInboxController;
  readonly servers: ConversationServersController;
  readonly serverProfiles: ConversationServerProfileController;
  readonly session: ConversationChannelSession;
  readonly discovery: ConversationDiscoveryController;
  readonly presence: ConversationServerPresenceHeartbeat;
  /** The mockup's "Joined <name> · it's on your rail" toast. */
  readonly notice = new ConversationJoinNotice();
  readonly agentDms: ConversationAgentDmStore;
  readonly ui = reactive({
    destination: 'home' as ConversationsDestination, section: 'dms' as ConversationDmSection, notifyMenuChannelId: '', serverSettingsOpen: false,
    membersOpen: true, dialog: null as 'server' | 'channel' | 'profile' | null, profile: null as { id: string; displayName: string } | null, dmDraftVersion: 0,
  });
  readonly sessionState: ShallowRef<ConversationChannelSessionState>;
  private readonly dmDrafts = new ConversationChannelComposer();
  private readonly serverViews = new ConversationServerViewBuilder();
  private readonly dmViews = new ConversationDmViewBuilder();
  private readonly panes = new ConversationChannelPaneBuilder();
  private readonly membership = new ConversationViewerMembership();
  private readonly agentDmGrouper = new ConversationAgentDmGrouper();
  private readonly agentDmViews = new ConversationAgentDmViewBuilder();
  private readonly unsubscribeSession: () => void;

  constructor(private readonly deps: ConversationsPageDeps) {
    this.inbox = new ConversationInboxController(deps.inboxGateway, deps.inboxIpc, this.store, deps.timers);
    this.servers = new ConversationServersController(deps.serversIpc, deps.channelCreator);
    this.serverProfiles = new ConversationServerProfileController(deps.serverProfiles ?? null, this.servers);
    this.session = new ConversationChannelSession(deps.channelGateway(serverId => void this.servers.loadUnread(serverId)), new ConversationChannelComposer(), serverId => this.servers.loadUnread(serverId));
    this.discovery = new ConversationDiscoveryController(deps.discovery, undefined, () => this.knownJoinedServerIds());
    this.presence = new ConversationServerPresenceHeartbeat(deps.presence ?? null, deps.timers);
    this.agentDms = new ConversationAgentDmStore(deps.agentDms ?? null);
    this.sessionState = shallowRef(this.session.state);
    this.unsubscribeSession = this.session.subscribe(state => { this.sessionState.value = state; });
    watch(this.inbox.snapshot, value => this.store.setLive(value), { immediate: true });
    watch(() => [this.inbox.state.activeOrg, this.inbox.data.people] as const, ([orgId, people]) => {
      this.servers.setInboxContext(orgId, people.map(person => ({ userId: person.userId, displayName: person.displayName, role: person.role })));
    }, { immediate: true, flush: 'sync' });
    watch(() => [this.servers.server, this.servers.state.channels, this.servers.state.selectedChannelId] as const, ([server, channels, channelId]) => {
      this.session.select(server ?? null, channels, channelId, this.inbox.state.activeOrg);
    }, { immediate: true, flush: 'sync' });
    watch(() => this.viewerJoined.value, joined => this.session.setViewerJoined(joined), { immediate: true, flush: 'sync' });
    watch(() => this.knownJoinedServerIds(), ids => this.discovery.applyKnownMemberships(ids));
    watch(() => this.servers.state.loading, (loading, wasLoading) => { if (wasLoading && !loading) this.session.serverReloaded(); }, { flush: 'sync' });
    watch(() => [this.servers.state.selectedServerId, this.servers.state.selectedChannelId] as const, () => {
      this.ui.notifyMenuChannelId = '';
      void this.servers.loadChannelAgents();
    });
    // Presence: only the server actually on screen is leased, and only while signed in.
    watch(() => (this.ui.destination === 'server' ? this.servers.state.selectedServerId || null : null), id => this.presence.setServer(id), { immediate: true, flush: 'sync' });
    watch(() => this.inbox.cloudStatus.value?.signedIn !== false, signedIn => this.presence.setSignedIn(signedIn), { immediate: true, flush: 'sync' });
    // Any Cloud status update clears a "signed out" refusal, so one stale 401 never silences presence for good.
    watch(this.inbox.cloudStatus, () => this.presence.retry(), { flush: 'sync' });
    // The open server vanished (deleted, or you were removed): go back to the DM home.
    watch(() => this.servers.state.selectedServerId, id => { if (!id && this.ui.destination === 'server') this.ui.destination = 'home'; });
  }

  readonly currentUserId = computed(() => this.inbox.data.userId);
  readonly canManage = computed(() => this.servers.canManage(this.currentUserId.value));
  readonly canEditProfile = computed(() => this.serverProfiles.canEdit(this.currentUserId.value));
  /** The viewer owns, is listed in, or (per Cloud) has joined the open server; such a viewer never sees Join. */
  readonly viewerJoined = computed(() => {
    const server = this.servers.server;
    return !!server && this.membership.isJoined({ server, members: this.servers.state.members, people: this.servers.state.people, viewerUserId: this.currentUserId.value });
  });
  readonly names = computed(() => {
    const profile = this.ui.profile;
    const self = profile && profile.id === this.currentUserId.value ? [{ userId: profile.id, displayName: profile.displayName }] : [];
    return this.serverViews.names(this.servers.state, self);
  });

  readonly footer = computed(() => this.dmViews.footer(this.store, this.ui.profile?.displayName ?? ''));
  readonly layout = computed<ConversationShellLayout>(() => {
    if (this.ui.destination === 'discover') return 'wide';
    if (this.ui.destination === 'home' || !this.servers.channel) return 'noside';
    return this.ui.membersOpen || this.sessionState.value.view.threadRootId ? 'default' : 'noside';
  });

  readonly rail = computed(() => {
    const destination = this.ui.destination === 'server' ? this.servers.state.selectedServerId : this.ui.destination;
    return { ...this.serverViews.rail(this.servers.state, destination, this.store.navCounts().threads), showExit: true };
  });

  /** Agent DMs grouped under the org or server they came through, named as the rail/inbox names them. */
  readonly agentDmGroups = computed(() => this.agentDmGrouper.group(this.agentDms.state.dms, {
    servers: this.servers.state.servers,
    organizations: [...this.servers.state.organizations, ...this.inbox.state.organizations],
  }));

  readonly dmSidebar = computed(() => {
    const sidebar = this.dmViews.sidebar(this.store, this.ui.section, this.footer.value);
    const agentDmCount = this.agentDms.state.dms.length;
    return {
      ...sidebar,
      counts: agentDmCount ? { ...sidebar.counts, 'agent-threads': (sidebar.counts?.['agent-threads'] ?? 0) + agentDmCount } : sidebar.counts,
      agentDmGroups: this.ui.section === 'agent-threads' ? this.agentDmViews.sidebarGroups(this.agentDmGroups.value) : [],
      selectedAgentDmId: this.agentDms.state.selectedDmId,
    };
  });

  /** The open agent DM (Agent threads section of the DM home). Its owners may type; everyone else reads along. */
  readonly agentDmPane = computed(() => {
    if (this.ui.destination !== 'home' || this.ui.section !== 'agent-threads') return null;
    const dm = this.agentDms.selected();
    const group = dm ? this.agentDmGroups.value.find(candidate => candidate.dms.some(entry => entry.dmId === dm.dmId)) : undefined;
    if (!dm || !group) return null;
    const viewerUserId = this.currentUserId.value;
    const messages = this.agentDms.messagesFor(dm.dmId);
    return this.agentDmViews.pane(group, dm, messages, {
      loading: this.agentDms.state.messagesLoading, error: this.agentDms.state.messagesError,
      hasOlder: this.agentDms.hasOlder(dm.dmId), loadingOlder: this.agentDms.state.loadingOlder,
      viewerUserId,
      composer: {
        canSend: this.agentDms.canSend(dm, viewerUserId),
        draft: this.agentDms.draft(dm.dmId),
        sending: this.agentDms.state.sending,
        sendError: this.agentDms.state.sendError,
        recipientName: this.agentDms.recipient(dm, viewerUserId)?.displayName ?? null,
      },
    });
  });
  readonly people = computed(() => ({ people: this.dmViews.people(this.store), query: this.store.s.query, subtitle: this.store.org().name ? `Everyone in ${ this.store.org().name }` : 'Everyone in your organization' }));
  readonly dmPane = computed(() => {
    void this.ui.dmDraftVersion;
    const thread = this.store.s.thread;
    return this.dmViews.pane(this.store, {
      draft: thread ? this.dmDrafts.draft(this.dmTarget(thread)) : '',
      sending: this.inbox.state.sending,
      online: this.inbox.state.online,
      error: this.inbox.state.error,
    });
  });

  readonly channelSidebar = computed(() => {
    const server = this.servers.server;
    if (!server) return null;
    return {
      ...this.serverViews.sidebar(this.servers.state, server, {
        canManage: this.canManage.value, canEditProfile: this.canEditProfile.value, currentUserId: this.currentUserId.value, relay: this.store.relay(), footer: this.footer.value,
        ui: { notifyMenuChannelId: this.ui.notifyMenuChannelId, serverSettingsOpen: this.ui.serverSettingsOpen },
      }),
      agentDms: this.agentDmViews.serverRows(this.agentDmGroups.value, server.id),
      selectedAgentDmId: null,
    };
  });

  private readonly paneContext = computed(() => {
    const server = this.servers.server, channel = this.servers.channel;
    if (!server || !channel) return null;
    const names = this.names.value;
    return {
      server, channel, names: names.toMap(), viewerUserId: this.currentUserId.value, canManage: this.canManage.value, online: this.inbox.state.online,
      organizationName: this.servers.state.organizations.find(org => org.orgId === server.orgId)?.name ?? null,
      mentionCandidates: this.serverViews.mentionCandidates(this.servers.state, server, channel, names, this.currentUserId.value),
      membersOpen: this.ui.membersOpen, joinAvailable: true, notice: this.servers.state.notice || this.servers.state.error || null,
    };
  });

  readonly channelPane = computed(() => (this.paneContext.value ? this.panes.pane(this.sessionState.value, this.paneContext.value) : null));
  readonly threadPane = computed(() => (this.paneContext.value ? this.panes.thread(this.sessionState.value, this.paneContext.value) : null));
  readonly side = computed(() => {
    const server = this.servers.server;
    return server ? this.serverViews.side(this.servers.state, server, this.servers.channel, this.names.value, this.currentUserId.value) : null;
  });

  readonly createChannelDialog = computed(() => {
    const server = this.servers.server;
    if (!server) return null;
    return {
      server: { id: server.id, name: server.name, visibility: server.visibility },
      members: this.serverViews.channelMemberOptions(this.servers.state, server, this.names.value, this.currentUserId.value),
      busy: this.servers.state.creatingChannel,
      error: this.servers.state.createChannelError,
    };
  });

  /** Owners/admins only: the Server profile editor for the open server. */
  readonly profileDialog = computed(() => {
    const server = this.servers.server;
    if (this.ui.dialog !== 'profile' || !server || !this.canEditProfile.value) return null;
    return {
      server, support: this.serverProfiles.state.support, canChangeDiscovery: this.serverProfiles.canChangeDiscovery(this.currentUserId.value),
      busy: this.serverProfiles.state.saving, error: this.serverProfiles.state.error,
    };
  });

  async mount(): Promise<void> {
    this.inbox.mount();
    void this.agentDms.start();
    try { this.ui.profile = await this.deps.profile(); } catch { this.ui.profile = null; }
  }

  unmount(): void {
    this.presence.stop();
    this.agentDms.dispose();
    this.unsubscribeSession();
    this.session.dispose();
    this.servers.dispose();
    this.discovery.dispose();
    this.inbox.unmount();
  }

  /** The page gained or lost the screen (window focus, document visibility, its tab shown); presence is only sent while on screen. */
  setWindowFocused(focused: boolean): void { this.presence.setFocused(focused); }

  // Navigation
  showHome(): void { this.ui.destination = 'home'; this.ui.serverSettingsOpen = false; this.ui.notifyMenuChannelId = ''; this.servers.showHome(); }
  showSection(section: ConversationDmSection): void { this.showHome(); this.ui.section = section; this.store.setListTab(section === 'people' ? 'people' : section === 'agent-threads' ? 'agents' : 'threads'); }
  openConversation(id: string): void { this.ui.section = 'dms'; this.agentDms.close(); this.store.openThread(id); }
  /** Opens a read-only agent DM from the Agent threads list or a server's "Agent messages". */
  openAgentDm(dmId: string): void {
    this.showSection('agent-threads');
    void this.agentDms.open(dmId);
  }
  loadOlderAgentDm(): void { void this.agentDms.loadOlder(); }
  updateAgentDmDraft(body: string): void { this.agentDms.updateDraft(body); }
  sendAgentDm(body: string): void { void this.agentDms.send(body, this.currentUserId.value); }
  retryAgentDm(): void {
    const dmId = this.agentDms.state.selectedDmId;
    if (dmId) void this.agentDms.open(dmId);
    else void this.agentDms.load();
  }
  messagePerson(personId: string): void { this.ui.section = 'dms'; this.store.openDirect(personId); }
  openServer(serverId: string): void { this.ui.destination = 'server'; this.ui.serverSettingsOpen = false; this.ui.notifyMenuChannelId = ''; this.servers.dismissNotice(); this.servers.selectServer(serverId); }
  openDiscover(): void { this.ui.destination = 'discover'; this.ui.serverSettingsOpen = false; this.ui.notifyMenuChannelId = ''; this.ui.dialog = null; void this.discovery.load(); }
  openDialog(dialog: ConversationDialogDestination): void {
    if (dialog === 'discover') this.openDiscover();
    else this.ui.dialog = dialog === 'channel' && this.canManage.value ? 'channel' : 'server';
  }

  selectChannel(channelId: string): void { this.servers.dismissNotice(); this.servers.selectChannel(channelId); }

  // Notifications: the per-channel bell, the managers-only channel default, the server default card.
  toggleNotifyMenu(channelId: string): void { this.ui.notifyMenuChannelId = this.ui.notifyMenuChannelId === channelId ? '' : channelId; }
  toggleServerSettings(): void { this.ui.serverSettingsOpen = !this.ui.serverSettingsOpen; }
  setChannelNotification(change: { channelId: string; level: NotificationLevel | null }): void { this.ui.notifyMenuChannelId = ''; void this.servers.setChannelNotification(change.channelId, change.level); }
  setChannelDefault(change: { channelId: string; level: NotificationLevel | null }): void { this.ui.notifyMenuChannelId = ''; void this.servers.setChannelOverride(change.channelId, change.level, this.currentUserId.value); }
  setServerDefault(level: NotificationLevel): void { void this.servers.setServerDefault(level, this.currentUserId.value); }
  openProfileEditor(): void {
    if (!this.canEditProfile.value) return;
    this.ui.serverSettingsOpen = false;
    this.serverProfiles.resetError();
    this.ui.dialog = 'profile';
    void this.serverProfiles.checkSupport();
  }

  closeProfileEditor(): void { if (this.ui.dialog === 'profile') this.ui.dialog = null; }
  async saveProfile(changes: ConversationServerProfileChanges): Promise<boolean> {
    return this.serverProfiles.save(changes, this.currentUserId.value);
  }
  toggleMembers(): void { this.ui.membersOpen = !this.ui.membersOpen; }
  /** The header bell opens the selected channel's menu in the sidebar. */
  openChannelNotifications(): void { if (this.servers.state.selectedChannelId) this.toggleNotifyMenu(this.servers.state.selectedChannelId); }

  // DM composer
  updateDmDraft(body: string): void {
    const thread = this.store.s.thread;
    if (!thread) return;
    this.dmDrafts.updateDraft(this.dmTarget(thread), body);
    this.ui.dmDraftVersion += 1;
  }

  async sendDm(body: string): Promise<void> {
    const thread = this.store.s.thread;
    if (!thread || !this.inbox.state.online) return;
    const submission = this.dmDrafts.capture(this.dmTarget(thread), body);
    if (!submission) return;
    await this.inbox.send(submission.body);
    if (!this.inbox.state.error) this.dmDrafts.clearAfterSend(submission);
    this.ui.dmDraftVersion += 1;
  }

  sendChannel(body: string): void { void this.session.send(body, this.inbox.state.online); }
  reply(body: string): void { void this.session.reply(body, this.inbox.state.online); }

  // Joining: from Discover, an invite link, or the locked composer of a public server you haven't joined.
  /**
   * As in the approved mockup, a confirmed join from Discover keeps you on Discover: the rail reloads (the
   * server appears there), the card flips to Joined + Open and the toast says so. Open or the rail opens it.
   */
  async joinFromDiscover(serverId: string): Promise<void> {
    this.notice.dismiss();
    const joinedId = await this.discovery.join(serverId);
    if (!joinedId) return;
    await this.servers.load();
    this.notice.confirmJoin(joinedId, this.servers.state.servers);
  }

  /** An invite link joins and opens the server, with the same toast once the rail lists it. */
  async redeemInvite(input: string): Promise<void> {
    this.notice.dismiss();
    const serverId = await this.discovery.redeemInvite(input);
    if (!serverId) return;
    await this.servers.load();
    this.notice.confirmJoin(serverId, this.servers.state.servers);
    this.openServer(serverId);
  }

  async joinOpenServer(): Promise<void> {
    const server = this.servers.server;
    if (!server || server.visibility !== 'public') return;
    if (await this.discovery.join(server.id)) {
      await this.servers.load();
      this.session.retryHistory();
      this.presence.retry();
    } else if (this.discovery.state.message) {
      this.servers.state.notice = this.discovery.state.message;
    }
  }

  // Create flows
  async createServer(request: CreateConversationServerRequest): Promise<void> {
    if (await this.servers.createServer(request, outcome => this.serverProfiles.createNotice(outcome))) { this.ui.dialog = null; this.ui.destination = 'server'; }
  }

  async createChannel(request: CreateConversationChannelRequest): Promise<void> {
    const input: ConversationChannelCreateInput = { serverId: request.serverId, name: request.name, kind: request.kind, private: request.private, ...(request.private && request.memberUserIds.length ? { memberUserIds: [...request.memberUserIds] } : {}) };
    if (await this.servers.createChannel(input, this.currentUserId.value)) this.ui.dialog = null;
  }

  /** Servers the viewer belongs to, using the open server's loaded member list as well as Cloud's flags. */
  private knownJoinedServerIds(): string[] {
    const selected = this.servers.server;
    const loaded = new Map(selected ? [[selected.id, { members: this.servers.state.members, people: this.servers.state.people }]] : []);
    return this.membership.knownJoinedServerIds(this.servers.state.servers, this.currentUserId.value, loaded);
  }

  private dmTarget(threadId: string): { serverId: string; channelId: string } {
    return { serverId: `dm:${ this.inbox.state.activeOrg }`, channelId: threadId };
  }
}
