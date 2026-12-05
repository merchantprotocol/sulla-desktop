// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { computed, reactive, ref, type ComputedRef } from 'vue';
import { ConversationInboxReadBoundary } from './ConversationInboxReadBoundary';
import { ConversationMemberNames } from './ConversationMemberNames';
import { ConversationProjection, type ConversationMessageData, type ConversationThreadProjection } from './ConversationProjection';
import { ConversationScreenStore, type LiveSnapshot, type OrgView, type PersonView } from './ConversationScreenStore';
import { ConversationViewBuilder } from './ConversationViewBuilder';
import { ConversationDataState, OrgConversationsLoader, type OrgConversationsGateway } from './OrgConversationsData';

export interface ConversationOrganizationRow { orgId: string; name: string; slug?: string; memberCount: number }
export interface ConversationCloudStatus { signedIn?: boolean; channel?: { state?: string } | null }

/** The inbox writes the page makes besides the loader's reads. */
export interface ConversationInboxIpc {
  organizations(): Promise<readonly ConversationOrganizationRow[]>;
  participant(orgId: string): Promise<{ userId: string }>;
  start(request: { orgId: string; participantUserIds: string[]; kind: 'direct' | 'group' }): Promise<{ conversationId: string }>;
  send(input: { orgId: string; conversationId: string; toUserIds: string[]; text: string }): Promise<{ message: unknown }>;
  onOrganizationChanged?(listener: (orgId: string) => void): () => void;
  onInboxRefreshAfterRead?(listener: (orgId: string) => void): () => void;
  setActiveOrganization?(orgId: string | null): void;
}

/** Timers behind the organization retry, injectable so tests don't wait. */
export interface ConversationTimers {
  setTimeout(callback: () => void, delay: number): number;
  clearTimeout(handle: number): void;
}

/**
 * Owns the organization DM inbox that the old Conversations.vue held inline: org discovery with backoff
 * retry, the stale-load-safe directory/inbox reads, sending, starting direct and group conversations, and
 * the live snapshot the DM views render. The screen store keeps navigation state (open thread, section).
 */
export class ConversationInboxController {
  readonly state = reactive({ organizations: [] as ConversationOrganizationRow[], activeOrg: '', sending: false, error: '', loading: false, online: true });
  readonly cloudStatus = ref<ConversationCloudStatus | null>(null);
  readonly dataState = new ConversationDataState();
  readonly threads: ComputedRef<ConversationThreadProjection[]>;
  readonly snapshot: ComputedRef<LiveSnapshot | null>;
  private readonly emptyConversations = ref<ConversationThreadProjection[]>([]);
  private readonly projection = new ConversationProjection();
  private readonly gateway: OrgConversationsGateway;
  private readonly retryDelays = [2_000, 5_000, 10_000, 20_000, 30_000];
  private mounted = false;
  private initializing = false;
  private lifecycleEpoch = 0;
  private inboxReadEpoch = 0;
  private readonly inboxAuthorizationEpochs = new Map<string, number>();
  private readonly deniedInboxOrgs = new Set<string>();
  private retryAttempt = 0;
  private retryTimer: number | undefined;
  private unsubscribeOrganizationChanged: (() => void) | undefined;
  private unsubscribeInboxRefreshAfterRead: (() => void) | undefined;
  private pendingLiveRefreshOrg: string | undefined;
  private liveRefreshLoop: Promise<void> | undefined;

  constructor(gateway: OrgConversationsGateway, private readonly ipc: ConversationInboxIpc, readonly store: ConversationScreenStore, private readonly timers: ConversationTimers) {
    this.gateway = gateway;
    const data = this.dataState.data;
    this.threads = computed(() => {
      // A sent message can briefly sit in both the inbox and the local list; keep one copy per id.
      const unique = new Map<string, ConversationMessageData>();
      for (const message of [...data.messages, ...data.localSent]) unique.set(message.messageId, message);
      const loaded = this.projection.project([...unique.values()], data.people, this.state.activeOrg, data.userId);
      const ids = new Set(loaded.map(thread => thread.id));
      return [...loaded, ...this.emptyConversations.value.filter(thread => !ids.has(thread.id))]
        .sort((a, b) => (b.messages.at(-1)?.createdAt ?? '').localeCompare(a.messages.at(-1)?.createdAt ?? ''));
    });
    this.snapshot = computed(() => this.buildSnapshot());
    store.sendHandler = text => void this.send(text);
    store.orgSwitchHandler = orgId => this.switchOrg(orgId);
    store.directHandler = personId => void this.openDirect(personId);
    store.groupHandler = personIds => void this.createGroup(personIds);
  }

  get data() { return this.dataState.data; }

  mount(): void {
    if (!this.mounted) {
      this.mounted = true;
      this.lifecycleEpoch++;
      this.unsubscribeOrganizationChanged = this.ipc.onOrganizationChanged?.(orgId => this.onOrganizationChanged(orgId));
      this.unsubscribeInboxRefreshAfterRead = this.ipc.onInboxRefreshAfterRead?.(orgId => this.onOrganizationChanged(orgId));
      if (this.state.activeOrg) this.ipc.setActiveOrganization?.(this.state.activeOrg);
    }
    void this.initialize();
  }

  unmount(): void {
    this.mounted = false;
    this.lifecycleEpoch++;
    this.inboxReadEpoch++;
    this.ipc.setActiveOrganization?.(null);
    this.unsubscribeOrganizationChanged?.();
    this.unsubscribeOrganizationChanged = undefined;
    this.unsubscribeInboxRefreshAfterRead?.();
    this.unsubscribeInboxRefreshAfterRead = undefined;
    this.pendingLiveRefreshOrg = undefined;
    this.clearRetry();
    this.store.dispose();
  }

  /** A signed-in status change with no organizations yet retries discovery straight away. */
  setCloudStatus(status: ConversationCloudStatus | null): void {
    this.cloudStatus.value = status;
    if (status?.signedIn === true && this.state.organizations.length === 0) {
      this.clearRetry();
      void this.initialize();
    }
  }

  setOnline(online: boolean): void { this.state.online = online; }

  /** A scoped, body-free invalidation; ignore stale/foreign orgs and refetch via the authenticated inbox gateway. */
  private onOrganizationChanged(orgId: string): void {
    if (!this.mounted || !orgId || orgId.length > 256 || orgId !== this.state.activeOrg) return;
    this.pendingLiveRefreshOrg = orgId;
    this.startLiveRefreshLoop();
  }

  private startLiveRefreshLoop(): void {
    if (this.liveRefreshLoop) return;
    this.liveRefreshLoop = this.drainLiveRefreshQueue()
      .catch(cause => { this.state.error = cause instanceof Error ? cause.message : 'Could not refresh conversations'; })
      .finally(() => {
        this.liveRefreshLoop = undefined;
        if (this.mounted && this.pendingLiveRefreshOrg) this.startLiveRefreshLoop();
      });
  }

  private async drainLiveRefreshQueue(): Promise<void> {
    while (this.mounted && this.pendingLiveRefreshOrg) {
      const orgId = this.pendingLiveRefreshOrg;
      this.pendingLiveRefreshOrg = undefined;
      if (orgId !== this.state.activeOrg) continue;
      await this.refresh();
    }
  }

  /** Loads the active org. A failed read keeps the last good data; an overtaken load writes nothing. */
  async refresh(): Promise<void> {
    const requestedOrg = this.state.activeOrg;
    if (!requestedOrg) return;
    const token = this.dataState.begin(requestedOrg);
    const readEpoch = ++this.inboxReadEpoch;
    const lifecycleEpoch = this.lifecycleEpoch;
    const boundary = new ConversationInboxReadBoundary(this.gateway, requestedOrg, readEpoch);
    this.state.loading = true;
    const load = await new OrgConversationsLoader(boundary).load(requestedOrg);
    if (boundary.readEpoch !== this.inboxReadEpoch || lifecycleEpoch !== this.lifecycleEpoch || requestedOrg !== this.state.activeOrg) return;
    if (!this.dataState.apply(token, requestedOrg, load)) return;
    if (boundary.authorizationDenied) this.clearDeniedInbox(requestedOrg, readEpoch, lifecycleEpoch);
    else if (load.messages !== undefined) this.markInboxAuthorized(requestedOrg);
    this.state.error = load.problems.join(' ');
    this.state.loading = false;
  }

  async initialize(): Promise<void> {
    if (!this.mounted || this.initializing) return;
    this.initializing = true;
    this.state.loading = true;
    try {
      this.state.organizations = [...await this.ipc.organizations()];
      if (!this.state.organizations.length) {
        // An empty success is a real answer: stop loading, show the empty home, and keep watching for one.
        this.state.error = '';
        this.state.loading = false;
        this.scheduleRetry();
        return;
      }
      this.retryAttempt = 0;
      this.clearRetry();
      if (!this.state.activeOrg) this.state.activeOrg = this.state.organizations[0].orgId;
      this.ipc.setActiveOrganization?.(this.state.activeOrg);
      this.state.loading = false;
      await this.refresh();
    } catch (cause) {
      this.state.error = cause instanceof Error ? cause.message : 'Could not load your organizations';
      this.state.loading = true;
      this.scheduleRetry();
    } finally {
      this.initializing = false;
      if (this.retryTimer === undefined && this.state.organizations.length) this.state.loading = false;
    }
  }

  switchOrg(orgId: string): void {
    if (orgId === this.state.activeOrg) return;
    this.lifecycleEpoch++;
    this.inboxReadEpoch++;
    this.state.activeOrg = orgId;
    this.ipc.setActiveOrganization?.(orgId);
    this.emptyConversations.value = [];
    void this.refresh();
  }

  async send(text: string): Promise<void> {
    const orgId = this.state.activeOrg;
    const conversationId = this.store.s.thread;
    const target = this.threads.value.find(thread => thread.id === conversationId);
    if (!conversationId || !target || !text.trim() || this.state.sending || this.deniedInboxOrgs.has(orgId)) return;
    const lifecycleEpoch = this.lifecycleEpoch;
    const authorizationEpoch = this.inboxAuthorizationEpoch(orgId);
    this.state.sending = true;
    this.state.error = '';
    try {
      const result = await this.ipc.send({ orgId, conversationId, toUserIds: target.participantIds, text: text.trim() });
      if (this.isCurrentInboxSend(orgId, lifecycleEpoch, authorizationEpoch)) this.dataState.addSent(result.message as ConversationMessageData);
    } catch (cause) {
      if (this.isCurrentInboxSend(orgId, lifecycleEpoch, authorizationEpoch)) this.state.error = cause instanceof Error ? cause.message : 'Message was not sent';
    } finally {
      this.state.sending = false;
    }
  }

  openDirect(personId: string): Promise<void> {
    return this.start([personId], 'direct', () => this.displayName(personId), 'Could not start conversation');
  }

  async createGroup(personIds: string[]): Promise<void> {
    const unique = [...new Set(personIds)];
    if (unique.length < 2) return;
    await this.start(unique, 'group', () => unique.map(id => this.displayName(id)).join(', '), 'Could not start group conversation');
  }

  displayName(id: string): string {
    return new ConversationMemberNames().add(this.data.people).nameOf(id);
  }

  private async start(personIds: string[], kind: 'direct' | 'group', title: () => string, failure: string): Promise<void> {
    this.state.error = '';
    try {
      const humanId = this.data.userId || (await this.ipc.participant(this.state.activeOrg)).userId;
      const participantIds = [humanId, ...personIds];
      const result = await this.ipc.start({ orgId: this.state.activeOrg, participantUserIds: participantIds, kind });
      const org = this.state.activeOrg;
      this.store.setListTab('threads');
      await this.refresh();
      if (this.state.activeOrg !== org) return;
      this.emptyConversations.value = [
        ...this.emptyConversations.value.filter(thread => thread.id !== result.conversationId),
        { id: result.conversationId, kind, title: title(), participantIds, messages: [], latest: '', unread: 0 },
      ];
      this.store.openThread(result.conversationId);
    } catch (cause) {
      this.state.error = cause instanceof Error ? cause.message : failure;
    }
  }

  private buildSnapshot(): LiveSnapshot | null {
    const activeOrg = this.state.activeOrg;
    if (!activeOrg) return null;
    const data = this.data;
    const views = new ConversationViewBuilder(data.people, data.userId);
    const orgs: OrgView[] = this.state.organizations.map(org => ({ id: org.orgId, name: org.name, initials: views.initials(org.name), memberCount: org.memberCount, gradient: views.orgGradient(org.orgId) }));
    const self = data.people.find(person => person.userId === data.userId);
    const people: PersonView[] = data.people.filter(person => person.userId !== data.userId).map(person => views.person(person));
    const bodies: LiveSnapshot['bodies'] = {};
    for (const thread of this.threads.value) bodies[thread.id] = thread.messages.map(message => views.message(message));
    return {
      orgId: activeOrg,
      orgName: this.state.organizations.find(org => org.orgId === activeOrg)?.name ?? '',
      orgs,
      me: self ? views.person(self) : null,
      people,
      invited: data.invited.map(entry => views.invitation(entry)),
      threads: this.threads.value.map(thread => views.thread(thread)),
      requests: [],
      bodies,
      relay: views.relayState(this.cloudStatus.value, this.state.online),
      online: this.state.online,
    };
  }

  private clearDeniedInbox(orgId: string, readEpoch: number, lifecycleEpoch: number): void {
    if (readEpoch !== this.inboxReadEpoch || lifecycleEpoch !== this.lifecycleEpoch || this.state.activeOrg !== orgId || this.data.org !== orgId) return;
    this.deniedInboxOrgs.add(orgId);
    this.inboxAuthorizationEpochs.set(orgId, this.inboxAuthorizationEpoch(orgId) + 1);
    this.data.messages = [];
    this.data.localSent = [];
    this.data.requests = [];
  }

  private markInboxAuthorized(orgId: string): void {
    this.deniedInboxOrgs.delete(orgId);
  }

  private inboxAuthorizationEpoch(orgId: string): number {
    return this.inboxAuthorizationEpochs.get(orgId) ?? 0;
  }

  private isCurrentInboxSend(orgId: string, lifecycleEpoch: number, authorizationEpoch: number): boolean {
    return this.state.activeOrg === orgId
      && this.lifecycleEpoch === lifecycleEpoch
      && !this.deniedInboxOrgs.has(orgId)
      && this.inboxAuthorizationEpoch(orgId) === authorizationEpoch;
  }

  private scheduleRetry(): void {
    if (!this.mounted || this.retryTimer !== undefined) return;
    const delay = this.retryDelays[Math.min(this.retryAttempt, this.retryDelays.length - 1)];
    this.retryAttempt++;
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = undefined;
      void this.initialize();
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer === undefined) return;
    this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }
}
