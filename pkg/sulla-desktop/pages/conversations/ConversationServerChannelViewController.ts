// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelInteractions,
  ConversationChannelMessage,
  ConversationChannelPageCursor,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../../shared/conversationChannelContract';
import { ConversationChannelThreadPaneModel, type ConversationChannelThreadPaneState } from './ConversationChannelThreadPaneModel';

export type ConversationServerChannelSelection = Readonly<{
  orgId: string | null;
  serverId: string | null;
  serverVisibility: 'organization' | 'public' | null;
  channelId: string | null;
  channelName: string;
  serverName: string;
}>;

export type ConversationServerChannelMessagePage = Readonly<{
  messages: readonly ConversationChannelMessage[];
  hasMore: boolean;
  nextBefore?: number | null;
  latestSeq?: number;
}>;

export interface ConversationServerChannelViewGateway extends ConversationChannelInteractions {
  messages(input: {
    orgId: string | null;
    serverId: string;
    serverVisibility: 'organization' | 'public';
    channelId: string;
    cursor?: ConversationChannelPageCursor;
  }): Promise<ConversationServerChannelMessagePage>;
  sendMessage(input: { orgId: string | null; serverId: string; channelId: string; body: string }): Promise<void>;
  markRead(input: { orgId: string | null; serverId: string; channelId: string; seq: number }): Promise<void>;
}

export type ConversationServerChannelViewState = Readonly<{
  selection: ConversationServerChannelSelection;
  messages: readonly ConversationChannelMessage[];
  capabilities: ConversationChannelCapabilities;
  capabilitiesLoading: boolean;
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  nextBefore: number | null;
  historyError: string | null;
  pageError: string | null;
  interactionError: string | null;
  threadRootId: string | null;
  thread: ConversationChannelThreadPaneState;
  busyMessageIds: ReadonlySet<string>;
}>;

const NO_CAPABILITIES: ConversationChannelCapabilities = {
  conversationChannelThreads: false,
  conversationChannelReactions: false,
  conversationChannelPins: false,
};

// Workers' deployment-wide flags are true at src/routes/conversation-servers.ts@487a8a4;
// public interaction requests still pass through the joined-server gate in the Cloud client.
const DEPLOYMENT_CAPABILITIES: ConversationChannelCapabilities = {
  conversationChannelThreads: true,
  conversationChannelReactions: true,
  conversationChannelPins: true,
};

type CachedCapabilities = { value: ConversationChannelCapabilities; expiresAt: number };

/** Owns channel selection, org/public interaction scope, capability gating and history cursors. */
export class ConversationServerChannelViewController {
  private readonly gateway: ConversationServerChannelViewGateway;
  private readonly scopedInteractions: OrganizationScopedInteractions;
  private readonly threadPane: ConversationChannelThreadPaneModel;
  private readonly capabilityCache = new Map<string, CachedCapabilities>();
  private readonly capabilityRequests = new Map<string, Promise<ConversationChannelCapabilities>>();
  private readonly capabilityEpochs = new Map<string, number>();
  private readonly listeners = new Set<(state: ConversationServerChannelViewState) => void>();
  private generation = 0;
  private currentState: ConversationServerChannelViewState;
  private unsubscribeThread: () => void = () => undefined;
  private suppressThreadUpdates = false;

  constructor(gateway: ConversationServerChannelViewGateway) {
    this.gateway = gateway;
    this.scopedInteractions = new OrganizationScopedInteractions(gateway);
    this.threadPane = new ConversationChannelThreadPaneModel(this.scopedInteractions);
    this.currentState = this.emptyState(this.emptySelection());
    this.unsubscribeThread = this.threadPane.subscribe((thread) => {
      if (this.suppressThreadUpdates) return;
      this.publish({ ...this.currentState, thread });
    });
  }

  get state(): ConversationServerChannelViewState {
    return this.currentState;
  }

  get threadPaneModel(): ConversationChannelThreadPaneModel {
    return this.threadPane;
  }

  updateSelectionNames(names: { channelName: string; serverName: string }): void {
    const selection = this.currentState.selection;
    if (selection.channelName === names.channelName && selection.serverName === names.serverName) return;
    this.publish({
      ...this.currentState,
      selection: { ...selection, channelName: names.channelName, serverName: names.serverName },
    });
  }

  subscribe(listener: (state: ConversationServerChannelViewState) => void): () => void {
    this.listeners.add(listener);
    listener(this.currentState);
    return () => this.listeners.delete(listener);
  }

  /** Invalidates old work and clears every org-owned view field before any new request starts. */
  async select(selection: ConversationServerChannelSelection): Promise<void> {
    const generation = ++this.generation;
    const normalized = this.normalizeSelection(selection);
    this.scopedInteractions.setOrgId(normalized.serverVisibility === 'organization' ? normalized.orgId ?? '' : '');
    this.suppressThreadUpdates = true;
    try {
      this.threadPane.close();
    } finally {
      this.suppressThreadUpdates = false;
    }
    this.publish(this.emptyState(normalized));

    if (!normalized.serverId || !normalized.serverVisibility) return;
    const work: Promise<void>[] = [];
    if (normalized.serverVisibility === 'organization') {
      if (!normalized.orgId) {
        this.publish({ ...this.currentState, interactionError: 'Select an organization to open this server.' });
        return;
      }
      work.push(this.loadCapabilities(normalized.orgId, generation));
    } else if (normalized.serverVisibility === 'public') {
      this.publish({ ...this.currentState, capabilities: DEPLOYMENT_CAPABILITIES });
    }
    if (normalized.channelId) work.push(this.loadPage(generation, normalized, undefined, 'replace'));
    await Promise.all(work);
  }

  async refresh(): Promise<void> {
    const selection = this.currentState.selection;
    if (!selection.serverId || !selection.serverVisibility || !selection.channelId) return;
    await this.loadPage(this.generation, selection, undefined, 'refresh');
  }

  async loadOlder(): Promise<void> {
    const selection = this.currentState.selection;
    const cursor = this.currentState.nextBefore;
    if (!selection.serverId || !selection.serverVisibility || !selection.channelId
      || !this.currentState.hasMore || cursor === null || this.currentState.loadingOlder) return;
    await this.loadPage(this.generation, selection, cursor, 'older');
  }

  async sendMessage(input: { serverId: string; channelId: string; body: string }): Promise<void> {
    const selection = this.currentState.selection;
    if (!selection.serverId || !selection.serverVisibility || !selection.channelId
      || input.serverId !== selection.serverId || input.channelId !== selection.channelId) {
      throw new Error('The selected channel changed before this message was sent.');
    }
    const generation = this.generation;
    await this.gateway.sendMessage({
      orgId: selection.orgId,
      serverId: selection.serverId,
      channelId: selection.channelId,
      body: input.body,
    });
    if (this.isCurrent(generation, selection)) await this.refresh();
  }

  openThread(input: { serverId: string; channelId: string; rootId: string }): void {
    const selection = this.currentState.selection;
    if (!this.currentState.capabilities.conversationChannelThreads || !input.rootId.trim()
      || input.serverId !== selection.serverId || input.channelId !== selection.channelId) return;
    this.publish({ ...this.currentState, threadRootId: input.rootId, interactionError: null });
  }

  closeThread(): void {
    this.threadPane.close();
    this.publish({ ...this.currentState, threadRootId: null });
  }

  async toggleReaction(input: ConversationChannelReactionRequest & { add: boolean }): Promise<boolean> {
    if (!this.currentState.capabilities.conversationChannelReactions || !this.isActiveTarget(input.serverId, input.channelId)) return false;
    return this.runMessageAction(input.messageId, async (isCurrent) => {
      const request = this.scopedRequest({ serverId: input.serverId, channelId: input.channelId, messageId: input.messageId, emoji: input.emoji });
      const result = input.add ? await this.gateway.addReaction(request) : await this.gateway.removeReaction(request);
      if (!isCurrent()) return false;
      if (!result.supported) return this.unsupported();
      this.replaceMessage(input.messageId, (message) => ({ ...message, reactions: result.value.reactions }));
      await this.refreshOpenThread(input.messageId);
      return true;
    });
  }

  async togglePin(input: ConversationChannelPinRequest & { pinned: boolean }): Promise<boolean> {
    if (!this.currentState.capabilities.conversationChannelPins || !this.isActiveTarget(input.serverId, input.channelId)) return false;
    return this.runMessageAction(input.messageId, async (isCurrent) => {
      const request = this.scopedRequest({ serverId: input.serverId, channelId: input.channelId, messageId: input.messageId });
      const result = input.pinned ? await this.gateway.pin(request) : await this.gateway.unpin(request);
      if (!isCurrent()) return false;
      if (!result.supported) return this.unsupported();
      this.replaceMessage(input.messageId, (message) => ({ ...message, pinnedAt: result.value.pinnedAt }));
      await this.refreshOpenThread(input.messageId);
      return true;
    });
  }

  async reply(body: string): Promise<boolean> {
    if (!this.currentState.capabilities.conversationChannelThreads) return false;
    return this.threadPane.reply(body);
  }

  async refreshCapabilities(): Promise<void> {
    const selection = this.currentState.selection;
    if (selection.serverVisibility !== 'organization' || !selection.orgId) return;
    this.invalidateCapabilities(selection.orgId);
    await this.loadCapabilities(selection.orgId, this.generation);
  }

  invalidateCapabilities(orgId?: string): void {
    const orgIds = orgId
      ? [orgId]
      : Array.from(new Set([...this.capabilityCache.keys(), ...this.capabilityRequests.keys()]));
    for (const id of orgIds) {
      this.capabilityEpochs.set(id, this.capabilityEpoch(id) + 1);
      this.capabilityCache.delete(id);
      this.capabilityRequests.delete(id);
    }
  }

  dispose(): void {
    this.generation += 1;
    this.threadPane.close();
    this.unsubscribeThread();
    this.listeners.clear();
  }

  private async loadCapabilities(orgId: string, generation: number): Promise<void> {
    const epoch = this.capabilityEpoch(orgId);
    this.publish({ ...this.currentState, capabilitiesLoading: true });
    try {
      const capabilities = await this.capabilitiesFor(orgId);
      if (generation !== this.generation || epoch !== this.capabilityEpoch(orgId)) return;
      this.publish({ ...this.currentState, capabilities, capabilitiesLoading: false });
    } catch {
      if (generation !== this.generation || epoch !== this.capabilityEpoch(orgId)) return;
      this.publish({ ...this.currentState, capabilities: NO_CAPABILITIES, capabilitiesLoading: false });
    }
  }

  private capabilitiesFor(orgId: string): Promise<ConversationChannelCapabilities> {
    const cached = this.capabilityCache.get(orgId);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.value);
    if (cached) this.capabilityCache.delete(orgId);
    const pending = this.capabilityRequests.get(orgId);
    if (pending) return pending;
    const epoch = this.capabilityEpoch(orgId);
    let request: Promise<ConversationChannelCapabilities>;
    request = this.gateway.capabilities(orgId).then((capabilities) => {
      if (epoch === this.capabilityEpoch(orgId)) {
        this.capabilityCache.set(orgId, { value: capabilities, expiresAt: Date.now() + 60_000 });
      }
      if (this.capabilityRequests.get(orgId) === request) this.capabilityRequests.delete(orgId);
      return capabilities;
    }, (error: unknown) => {
      if (this.capabilityRequests.get(orgId) === request) this.capabilityRequests.delete(orgId);
      throw error;
    });
    this.capabilityRequests.set(orgId, request);
    return request;
  }

  private capabilityEpoch(orgId: string): number {
    return this.capabilityEpochs.get(orgId) ?? 0;
  }

  private async loadPage(
    generation: number,
    selection: ConversationServerChannelSelection,
    before: number | undefined,
    mode: 'replace' | 'older' | 'refresh',
  ): Promise<void> {
    if (!selection.serverId || !selection.serverVisibility || !selection.channelId) return;
    const loadingState = mode === 'older'
      ? { ...this.currentState, loadingOlder: true, pageError: null }
      : { ...this.currentState, loading: true, historyError: null, pageError: null };
    this.publish(loadingState);
    try {
      const page = await this.gateway.messages({
        orgId: selection.orgId,
        serverId: selection.serverId,
        serverVisibility: selection.serverVisibility,
        channelId: selection.channelId,
        cursor: { ...(before !== undefined ? { before } : {}), limit: 100 },
      });
      if (!this.isCurrent(generation, selection)) return;
      const messages = mode === 'replace'
        ? this.mergeMessages([], page.messages)
        : this.mergeMessages(this.currentState.messages, page.messages);
      const preservedCursor = mode === 'refresh' && this.currentState.messages.length > page.messages.length
        ? this.currentState.nextBefore
        : undefined;
      const nextBefore = mode === 'refresh' && preservedCursor !== undefined
        ? preservedCursor
        : page.hasMore ? page.nextBefore ?? page.messages[0]?.seq ?? null : null;
      this.publish({
        ...this.currentState,
        messages,
        hasMore: mode === 'refresh' && preservedCursor !== undefined ? this.currentState.hasMore : page.hasMore && nextBefore !== null,
        nextBefore,
        loading: false,
        loadingOlder: false,
        historyError: null,
        pageError: null,
      });
      const readThrough = mode === 'older' ? undefined : page.latestSeq ?? page.messages[page.messages.length - 1]?.seq;
      if (readThrough !== undefined) {
        try {
          await this.gateway.markRead({ orgId: selection.orgId, serverId: selection.serverId, channelId: selection.channelId, seq: readThrough });
        } catch { /* Mark-read failure must not hide the loaded channel history. */ }
      }
    } catch {
      if (!this.isCurrent(generation, selection)) return;
      this.publish({
        ...this.currentState,
        loading: false,
        loadingOlder: false,
        historyError: mode === 'older' || (mode === 'refresh' && this.currentState.messages.length > 0)
          ? this.currentState.historyError
          : 'Could not load channel messages.',
        pageError: mode === 'older'
          ? 'Could not load earlier messages.'
          : mode === 'refresh' && this.currentState.messages.length > 0 ? 'Could not refresh channel messages.' : null,
      });
    }
  }

  private async runMessageAction(messageId: string, action: (isCurrent: () => boolean) => Promise<boolean>): Promise<boolean> {
    const generation = this.generation;
    const selection = this.currentState.selection;
    const isCurrent = (): boolean => this.isCurrent(generation, selection);
    const busy = new Set(this.currentState.busyMessageIds);
    busy.add(messageId);
    this.publish({ ...this.currentState, busyMessageIds: busy, interactionError: null });
    try {
      const result = await action(isCurrent);
      return isCurrent() && result;
    } catch {
      if (isCurrent()) this.publish({ ...this.currentState, interactionError: 'This channel action could not be completed.' });
      return false;
    } finally {
      if (isCurrent()) {
        const next = new Set(this.currentState.busyMessageIds);
        next.delete(messageId);
        this.publish({ ...this.currentState, busyMessageIds: next });
      }
    }
  }

  private unsupported(): false {
    this.publish({ ...this.currentState, interactionError: 'This action is not available in this organization.' });
    return false;
  }

  private replaceMessage(id: string, update: (message: ConversationChannelMessage) => ConversationChannelMessage): void {
    this.publish({
      ...this.currentState,
      messages: this.currentState.messages.map((message) => message.id === id ? update(message) : message),
    });
  }

  private async refreshOpenThread(messageId: string): Promise<void> {
    const selection = this.currentState.selection;
    if (!this.currentState.threadRootId || !selection.serverId || !selection.channelId) return;
    const thread = this.threadPane.state;
    if (thread.root?.id === messageId || thread.replies.some((reply) => reply.id === messageId)) {
      await this.threadPane.load({ serverId: selection.serverId, channelId: selection.channelId, rootId: this.currentState.threadRootId });
    }
  }

  private scopedRequest<T extends { serverId: string; channelId: string }>(input: T): T & { orgId?: string } {
    const selection = this.currentState.selection;
    if (selection.serverVisibility === 'public') return input;
    const orgId = selection.orgId;
    if (!orgId) throw new Error('Select an organization to use channel interactions.');
    return { ...input, orgId };
  }

  private normalizeSelection(selection: ConversationServerChannelSelection): ConversationServerChannelSelection {
    return {
      orgId: selection.orgId?.trim() || null,
      serverId: selection.serverId?.trim() || null,
      serverVisibility: selection.serverVisibility,
      channelId: selection.channelId?.trim() || null,
      channelName: selection.channelName ?? '',
      serverName: selection.serverName ?? '',
    };
  }

  private isCurrent(generation: number, selection: ConversationServerChannelSelection): boolean {
    return generation === this.generation
      && this.currentState.selection.orgId === selection.orgId
      && this.currentState.selection.serverId === selection.serverId
      && this.currentState.selection.channelId === selection.channelId;
  }

  private isActiveTarget(serverId: string, channelId: string): boolean {
    return this.currentState.selection.serverId === serverId && this.currentState.selection.channelId === channelId;
  }

  private mergeMessages(current: readonly ConversationChannelMessage[], incoming: readonly ConversationChannelMessage[]): ConversationChannelMessage[] {
    const messages = new Map<string, ConversationChannelMessage>();
    for (const message of current) messages.set(message.id, message);
    for (const message of incoming) messages.set(message.id, message);
    return Array.from(messages.values()).sort((left, right) => left.seq - right.seq);
  }

  private emptySelection(): ConversationServerChannelSelection {
    return { orgId: null, serverId: null, serverVisibility: null, channelId: null, channelName: '', serverName: '' };
  }

  private emptyState(selection: ConversationServerChannelSelection): ConversationServerChannelViewState {
    return {
      selection,
      messages: [],
      capabilities: NO_CAPABILITIES,
      capabilitiesLoading: false,
      loading: false,
      loadingOlder: false,
      hasMore: false,
      nextBefore: null,
      historyError: null,
      pageError: null,
      interactionError: null,
      threadRootId: null,
      thread: this.threadPane?.state ?? {
        root: null, replies: [], hasMore: false, nextBefore: null, loading: false, loadingOlder: false,
        sending: false, loadError: null, pageError: null, replyError: null,
      },
      busyMessageIds: new Set(),
    };
  }

  private publish(state: ConversationServerChannelViewState): void {
    this.currentState = state;
    for (const listener of this.listeners) listener(state);
  }
}

/** Pins org requests and leaves public interactions on the joined-server authorization path. */
class OrganizationScopedInteractions implements ConversationChannelInteractions {
  private readonly delegate: ConversationChannelInteractions;
  private orgId = '';

  constructor(delegate: ConversationChannelInteractions) {
    this.delegate = delegate;
  }

  setOrgId(orgId: string): void {
    this.orgId = orgId;
  }

  listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> {
    return this.delegate.listThread(this.withOrg(input));
  }

  postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<{ message: ConversationChannelMessage }>> {
    return this.delegate.postReply(this.withOrg(input));
  }

  addReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return this.delegate.addReaction(this.withOrg(input));
  }

  removeReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return this.delegate.removeReaction(this.withOrg(input));
  }

  pin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return this.delegate.pin(this.withOrg(input));
  }

  unpin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return this.delegate.unpin(this.withOrg(input));
  }

  capabilities(orgId: string): Promise<ConversationChannelCapabilities> {
    return this.delegate.capabilities(orgId);
  }

  private withOrg<T extends { serverId: string; channelId: string }>(input: T): T & { orgId?: string } {
    return this.orgId ? { ...input, orgId: this.orgId } : input;
  }
}
