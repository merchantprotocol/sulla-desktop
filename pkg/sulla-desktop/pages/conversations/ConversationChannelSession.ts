// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ConversationChannelComposer, type ConversationChannelTarget } from './ConversationChannelComposer';
import { ConversationMembershipGateway } from './ConversationMembershipGateway';
import {
  ConversationServerChannelViewController,
  type ConversationServerChannelViewGateway,
  type ConversationServerChannelViewState,
} from './ConversationServerChannelViewController';
import { ConversationServersLiveUpdateHandler } from './ConversationServersLiveUpdateHandler';
import type { ConversationChannel, ConversationServer } from './ConversationServersData';

/** What the session publishes beyond the controller: send/reply drafts and their in-flight state. */
export interface ConversationChannelSessionState {
  view: ConversationServerChannelViewState;
  draft: string;
  sending: boolean;
  sendError: string | null;
  threadDraft: string;
  /** The open public channel refused the read and the viewer isn't known to be a member of the server. */
  joinRequired: boolean;
}

/**
 * One open server channel: selection, history, send-once, drafts per channel, thread replies, reactions,
 * pins and live refresh. It moves the binding that ConversationServerChannelView.vue held into a class,
 * keeping the existing controller, gateway, composer and thread-pane model unchanged underneath.
 */
export class ConversationChannelSession {
  private readonly membership: ConversationMembershipGateway;
  private readonly controller: ConversationServerChannelViewController;
  private readonly listeners = new Set<(state: ConversationChannelSessionState) => void>();
  private readonly liveUpdates: ConversationServersLiveUpdateHandler;
  private server: ConversationServer | null = null;
  private channels: readonly ConversationChannel[] = [];
  private selectionKey = '';
  private sending = false;
  private sendError: string | null = null;
  private threadDraft = '';
  private viewerJoined = false;
  private current: ConversationChannelSessionState;
  private readonly unsubscribe: () => void;

  constructor(
    gateway: ConversationServerChannelViewGateway,
    private readonly composer: ConversationChannelComposer,
    private readonly refreshUnread: (serverId: string) => Promise<void>,
  ) {
    this.membership = new ConversationMembershipGateway(gateway);
    this.controller = new ConversationServerChannelViewController(this.membership);
    this.liveUpdates = new ConversationServersLiveUpdateHandler({
      selectedChannelId: () => this.controller.state.selection.channelId ?? '',
      hasChannel: channelId => this.channels.some(item => item.id === channelId),
      refreshMessages: () => this.controller.refresh(),
      refreshUnread: () => (this.server ? this.refreshUnread(this.server.id) : Promise.resolve()),
    });
    this.current = this.snapshot(this.controller.state);
    this.unsubscribe = this.controller.subscribe(view => this.publish(view));
  }

  get state(): ConversationChannelSessionState { return this.current; }

  subscribe(listener: (state: ConversationChannelSessionState) => void): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }

  /**
   * Opens a server channel. Repeating the same ids (a parent refresh) neither reselects nor refetches;
   * a changed id drops the old thread and reply draft before the new history loads.
   */
  select(server: ConversationServer | null, channels: readonly ConversationChannel[], channelId: string, fallbackOrgId: string): void {
    this.server = server;
    this.channels = channels;
    const channel = channels.find(item => item.id === channelId) ?? null;
    const orgId = server?.visibility === 'organization' ? server.orgId ?? fallbackOrgId : null;
    const key = JSON.stringify([orgId, server?.id ?? null, server?.visibility ?? null, channel?.id ?? null]);
    if (key !== this.selectionKey) {
      this.selectionKey = key;
      this.threadDraft = '';
      this.sendError = null;
      void this.controller.select({
        orgId,
        serverId: server?.id ?? null,
        serverVisibility: server?.visibility ?? null,
        channelId: channel?.id ?? null,
        channelName: channel?.name ?? '',
        serverName: server?.name ?? '',
      });
    }
    this.controller.updateSelectionNames({ channelName: channel?.name ?? '', serverName: server?.name ?? '' });
    this.publish(this.controller.state);
  }

  /**
   * What the page knows about the viewer's membership of the open server (owner, listed member, or Cloud's
   * `joined: true`). A known member is never shown the Join prompt, even if a history read was refused.
   */
  setViewerJoined(joined: boolean): void {
    if (this.viewerJoined === joined) return;
    this.viewerJoined = joined;
    this.publish(this.controller.state);
  }

  /** A finished server reload may have changed the viewer's role, so org capabilities are re-read. */
  serverReloaded(): void { void this.controller.refreshCapabilities(); }

  updateDraft(body: string): void {
    const target = this.target();
    if (!target) return;
    this.composer.updateDraft(target, body);
    this.sendError = null;
    this.publish(this.controller.state);
  }

  /** Sends the draft once. The draft clears only if it wasn't edited while the send was in flight. */
  async send(body: string, online: boolean): Promise<void> {
    const target = this.target();
    if (!target || !online || this.sending) return;
    const submission = this.composer.capture(target, body);
    if (!submission || submission.body.length > 4000) return;
    this.sending = true;
    this.sendError = null;
    this.publish(this.controller.state);
    try {
      await this.controller.sendMessage(submission);
      this.composer.clearAfterSend(submission);
    } catch {
      this.sendError = 'Could not send this message. Try again.';
    } finally {
      this.sending = false;
      this.publish(this.controller.state);
    }
  }

  openThread(rootId: string): void {
    const target = this.target();
    if (!target) return;
    this.controller.openThread({ ...target, rootId });
    if (this.controller.state.threadRootId !== rootId) return;
    this.threadDraft = '';
    void this.controller.threadPaneModel.load({ ...target, rootId });
  }

  closeThread(): void {
    this.threadDraft = '';
    this.controller.closeThread();
  }

  updateThreadDraft(body: string): void {
    this.threadDraft = body;
    this.publish(this.controller.state);
  }

  async reply(body: string, online: boolean): Promise<void> {
    if (!online || !body.trim() || body.length > 4000) return;
    if (await this.controller.reply(body)) {
      if (this.threadDraft === body) this.threadDraft = '';
      await this.controller.refresh();
    }
  }

  retryThread(): void {
    const target = this.target();
    const rootId = this.controller.state.threadRootId;
    if (target && rootId) void this.controller.threadPaneModel.load({ ...target, rootId });
  }

  loadOlderReplies(): void { void this.controller.threadPaneModel.loadOlder(); }

  toggleReaction(messageId: string, emoji: string, add: boolean): void {
    const target = this.target();
    if (target) void this.controller.toggleReaction({ ...target, messageId, emoji, add });
  }

  togglePin(messageId: string, pinned: boolean): void {
    const target = this.target();
    if (target) void this.controller.togglePin({ ...target, messageId, pinned });
  }

  retryHistory(): void { void this.controller.refresh(); }
  loadOlder(): void { void this.controller.loadOlder(); }

  /** A `conversation-servers:changed` event: refresh the open history or the other channels' unread counts. */
  channelChanged(channelId: string | undefined): void {
    void this.liveUpdates.refresh(channelId).catch(() => undefined);
  }

  dispose(): void {
    this.unsubscribe();
    this.listeners.clear();
    this.controller.dispose();
  }

  private target(): ConversationChannelTarget | null {
    const selection = this.controller.state.selection;
    return selection.serverId && selection.channelId ? { serverId: selection.serverId, channelId: selection.channelId } : null;
  }

  private publish(view: ConversationServerChannelViewState): void {
    this.current = this.snapshot(view);
    for (const listener of this.listeners) listener(this.current);
  }

  private snapshot(view: ConversationServerChannelViewState): ConversationChannelSessionState {
    const target = view.selection.serverId && view.selection.channelId ? { serverId: view.selection.serverId, channelId: view.selection.channelId } : null;
    return {
      view,
      draft: target ? this.composer.draft(target) : '',
      sending: this.sending,
      sendError: this.sendError,
      threadDraft: this.threadDraft,
      // Only a refused read (never empty history alone) of a server the viewer isn't known to belong to asks them to join.
      joinRequired: !!target && !this.viewerJoined && !view.loading && view.messages.length === 0 && this.membership.requiresMembership(target.serverId, target.channelId),
    };
  }
}
