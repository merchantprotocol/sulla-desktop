// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationChannelInteractions,
  ConversationChannelMessage,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../../shared/conversationChannelContract';

export interface ConversationChannelThreadPaneState {
  root: ConversationChannelMessage | null;
  replies: ConversationChannelMessage[];
  hasMore: boolean;
  nextBefore: number | null;
  loading: boolean;
  loadingOlder: boolean;
  sending: boolean;
  loadError: string | null;
  pageError: string | null;
  replyError: string | null;
}

type ThreadPageResult = Awaited<ReturnType<ConversationChannelInteractions['listThread']>>;
type ReplyResult = Awaited<ReturnType<ConversationChannelInteractions['postReply']>>;

/** Owns thread loading, cursor paging and reply lifecycle for the channel thread pane. */
export class ConversationChannelThreadPaneModel {
  private readonly interactions: ConversationChannelInteractions;
  private request?: ConversationChannelThreadRequest;
  private generation = 0;
  private listeners = new Set<(state: ConversationChannelThreadPaneState) => void>();
  private currentState: ConversationChannelThreadPaneState = this.emptyState();

  constructor(interactions: ConversationChannelInteractions) {
    this.interactions = interactions;
  }

  get state(): ConversationChannelThreadPaneState {
    return this.currentState;
  }

  subscribe(listener: (state: ConversationChannelThreadPaneState) => void): () => void {
    this.listeners.add(listener);
    listener(this.currentState);
    return () => this.listeners.delete(listener);
  }

  async load(request: ConversationChannelThreadRequest): Promise<void> {
    this.request = { ...request, cursor: undefined };
    const generation = ++this.generation;
    this.publish({ ...this.emptyState(), loading: true });
    try {
      const result = await this.interactions.listThread({
        serverId: request.serverId,
        channelId: request.channelId,
        rootId: request.rootId,
        cursor: { limit: 50 },
      });
      if (!this.isCurrent(generation)) return;
      const page = this.readThreadResult(result);
      this.applyPage(page, 'replace');
    } catch {
      if (this.isCurrent(generation)) this.publish({ ...this.currentState, loadError: 'Could not load this thread.' });
    } finally {
      if (this.isCurrent(generation)) this.publish({ ...this.currentState, loading: false });
    }
  }

  async loadOlder(): Promise<void> {
    const request = this.request;
    const before = this.currentState.nextBefore;
    if (!request || before === null || !this.currentState.hasMore || this.currentState.loading || this.currentState.loadingOlder) return;
    const generation = this.generation;
    this.publish({ ...this.currentState, loadingOlder: true, pageError: null });
    try {
      const result = await this.interactions.listThread({
        serverId: request.serverId,
        channelId: request.channelId,
        rootId: request.rootId,
        cursor: { before, limit: 50 },
      });
      if (!this.isCurrent(generation)) return;
      const page = this.readThreadResult(result);
      this.applyPage(page, 'merge');
    } catch {
      if (this.isCurrent(generation)) this.publish({ ...this.currentState, pageError: 'Could not load earlier replies.' });
    } finally {
      if (this.isCurrent(generation)) this.publish({ ...this.currentState, loadingOlder: false });
    }
  }

  async reply(body: string): Promise<boolean> {
    const request = this.request;
    const text = body.trim();
    if (!request || !this.currentState.root || this.currentState.loading || this.currentState.sending
      || !text || text.length > 4000) return false;
    const generation = this.generation;
    const input: ConversationChannelReplyRequest = {
      serverId: request.serverId,
      channelId: request.channelId,
      rootId: request.rootId,
      body: text,
    };
    this.publish({ ...this.currentState, sending: true, replyError: null });
    let sent = false;
    try {
      const result = await this.interactions.postReply(input);
      if (!this.isCurrent(generation)) return false;
      const message = this.readReplyResult(result);
      const replyRootId = message.threadRootId;
      if (replyRootId && replyRootId !== request.rootId) throw new Error('Unexpected reply root');
      this.publish({
        ...this.currentState,
        replies: this.mergeReplies(this.currentState.replies, [message]),
      });
      sent = true;
    } catch {
      if (this.isCurrent(generation)) this.publish({ ...this.currentState, replyError: 'Could not send this reply.' });
    } finally {
      if (this.isCurrent(generation)) this.publish({ ...this.currentState, sending: false });
    }
    return sent;
  }

  close(): void {
    this.generation += 1;
    this.request = undefined;
    this.publish(this.emptyState());
  }

  private readThreadResult(result: ThreadPageResult): ConversationChannelThreadPage {
    if (!result.supported) throw new Error('Threads are not available');
    if (this.request && result.value.root.id !== this.request.rootId) throw new Error('Unexpected thread root');
    return result.value;
  }

  private readReplyResult(result: ReplyResult): ConversationChannelMessage {
    if (!result.supported) throw new Error('Replies are not available');
    return result.value.message;
  }

  private applyPage(page: ConversationChannelThreadPage, mode: 'replace' | 'merge'): void {
    this.publish({
      ...this.currentState,
      root: page.root,
      replies: mode === 'replace' ? this.mergeReplies([], page.replies) : this.mergeReplies(this.currentState.replies, page.replies),
      hasMore: page.hasMore,
      nextBefore: page.nextBefore ?? null,
      loadError: null,
      pageError: null,
    });
  }

  private mergeReplies(current: readonly ConversationChannelMessage[], incoming: readonly ConversationChannelMessage[]): ConversationChannelMessage[] {
    const messages = new Map<string, ConversationChannelMessage>();
    for (const message of current) messages.set(message.id, message);
    for (const message of incoming) messages.set(message.id, message);
    return Array.from(messages.values()).sort((left, right) => left.seq - right.seq);
  }

  private isCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  private emptyState(): ConversationChannelThreadPaneState {
    return {
      root: null,
      replies: [],
      hasMore: false,
      nextBefore: null,
      loading: false,
      loadingOlder: false,
      sending: false,
      loadError: null,
      pageError: null,
      replyError: null,
    };
  }

  private publish(state: ConversationChannelThreadPaneState): void {
    this.currentState = state;
    for (const listener of this.listeners) listener(state);
  }
}
