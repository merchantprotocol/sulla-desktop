// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelMessage,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../../shared/conversationChannelContract';
import {
  ConversationServerChannelViewController,
  type ConversationServerChannelMessagePage,
  type ConversationServerChannelSelection,
  type ConversationServerChannelViewGateway,
  type ConversationServerChannelViewState,
} from './ConversationServerChannelViewController';

class Deferred<T> {
  promise: Promise<T>;
  resolve!: (value: T) => void;

  constructor() {
    this.promise = new Promise<T>((resolve) => { this.resolve = resolve; });
  }
}

class FakeConversationServerChannelGateway implements ConversationServerChannelViewGateway {
  messageRequests: Parameters<ConversationServerChannelViewGateway['messages']>[0][] = [];
  threadRequests: ConversationChannelThreadRequest[] = [];
  replyRequests: ConversationChannelReplyRequest[] = [];
  reactionRequests: ConversationChannelReactionRequest[] = [];
  pinRequests: ConversationChannelPinRequest[] = [];
  capabilitiesRequests: string[] = [];
  markReadRequests: { orgId: string | null; serverId: string; channelId: string; seq: number }[] = [];
  pages: ConversationServerChannelMessagePage[] = [];
  capabilitiesValue: ConversationChannelCapabilities = {
    conversationChannelThreads: true,
    conversationChannelReactions: true,
    conversationChannelPins: true,
  };
  messageHandler?: (input: Parameters<ConversationServerChannelViewGateway['messages']>[0]) => Promise<ConversationServerChannelMessagePage>;
  capabilityHandler?: (orgId: string) => Promise<ConversationChannelCapabilities>;
  markReadHandler?: (input: { orgId: string | null; serverId: string; channelId: string; seq: number }) => Promise<void> | void;
  threadHandler?: (input: ConversationChannelThreadRequest) => Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>>;
  sendHandler?: (input: { orgId: string | null; serverId: string; channelId: string; body: string }) => Promise<void>;

  messages(input: Parameters<ConversationServerChannelViewGateway['messages']>[0]): Promise<ConversationServerChannelMessagePage> {
    this.messageRequests.push(input);
    if (this.messageHandler) return this.messageHandler(input);
    return Promise.resolve(this.pages.shift() ?? this.page([]));
  }

  async sendMessage(input: { orgId: string | null; serverId: string; channelId: string; body: string }): Promise<void> {
    if (this.sendHandler) await this.sendHandler(input);
  }

  async markRead(input: { orgId: string | null; serverId: string; channelId: string; seq: number }): Promise<void> {
    this.markReadRequests.push(input);
    await this.markReadHandler?.(input);
  }

  capabilities(orgId: string): Promise<ConversationChannelCapabilities> {
    this.capabilitiesRequests.push(orgId);
    return this.capabilityHandler ? this.capabilityHandler(orgId) : Promise.resolve(this.capabilitiesValue);
  }

  listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> {
    this.threadRequests.push(input);
    if (this.threadHandler) return this.threadHandler(input);
    const root = message(input.rootId, 1);
    return Promise.resolve({ supported: true, value: { root, replies: [], hasMore: false, nextBefore: null, latestSeq: 1 } });
  }

  async postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<{ message: ConversationChannelMessage }>> {
    this.replyRequests.push(input);
    return { supported: true, value: { message: { ...message('reply', 2), threadRootId: input.rootId, body: input.body } } };
  }

  async addReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    this.reactionRequests.push(input);
    return { supported: true, value: { reactions: [{ emoji: input.emoji, count: 1, reacted: true }] } };
  }

  async removeReaction(input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    this.reactionRequests.push(input);
    return { supported: true, value: { reactions: [] } };
  }

  async pin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    this.pinRequests.push(input);
    return { supported: true, value: { pinnedAt: '2026-11-29T00:00:00.000Z' } };
  }

  async unpin(input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    this.pinRequests.push(input);
    return { supported: true, value: { pinnedAt: null } };
  }

  private page(messages: readonly ConversationChannelMessage[], hasMore = false, nextBefore: number | null = null): ConversationServerChannelMessagePage {
    return { messages, hasMore, nextBefore };
  }
}

function message(id: string, seq: number): ConversationChannelMessage {
  return {
    id,
    seq,
    authorUserId: 'owner',
    authorAgentId: null,
    kind: 'text',
    body: id,
    createdAt: '2026-11-29T00:00:00.000Z',
  };
}

function selection(orgId: string | null, serverId: string, channelId: string | null, name = 'general'): ConversationServerChannelSelection {
  return {
    orgId,
    serverId,
    serverVisibility: 'organization',
    channelId,
    channelName: channelId ? name : '',
    serverName: serverId,
  };
}

describe('ConversationServerChannelViewController', () => {
  it('clears synchronously on org switch and drops delayed messages and capabilities from the prior org', async () => {
    // risk: tenant isolation; delayed responses must never render a prior org in the selected org view
    const gateway = new FakeConversationServerChannelGateway();
    const oldMessages = new Deferred<ConversationServerChannelMessagePage>();
    const oldCapabilities = new Deferred<ConversationChannelCapabilities>();
    const initialPageApplied = new Deferred<void>();
    gateway.messageHandler = (input) => input.orgId === 'org-a'
      ? Promise.resolve({ messages: [message('org-a-visible', 1)], hasMore: false })
      : Promise.resolve({ messages: [message('org-b-message', 2)], hasMore: false });
    gateway.capabilityHandler = (orgId) => orgId === 'org-a' ? oldCapabilities.promise : Promise.resolve({
      conversationChannelThreads: false,
      conversationChannelReactions: false,
      conversationChannelPins: false,
    });
    gateway.markReadHandler = (input) => {
      if (input.orgId === 'org-a') initialPageApplied.resolve();
    };
    const controller = new ConversationServerChannelViewController(gateway);

    const staleLoad = controller.select(selection('org-a', 'server-a', 'channel-a'));
    await initialPageApplied.promise;
    expect(controller.state.messages.map((item) => item.id)).toEqual(['org-a-visible']);

    gateway.messageHandler = (input) => input.orgId === 'org-a' ? oldMessages.promise : Promise.resolve({
      messages: [message('org-b-message', 2)], hasMore: false,
    });
    const staleRefresh = controller.refresh();
    const switchSelection = controller.select(selection('org-b', 'server-b', 'channel-b'));
    expect(controller.state.selection.orgId).toBe('org-b');
    expect(controller.state.messages).toEqual([]);
    expect(controller.state.thread.root).toBeNull();
    await switchSelection;
    oldMessages.resolve({ messages: [message('org-a-secret', 1)], hasMore: false });
    oldCapabilities.resolve({ conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true });
    await Promise.all([staleLoad, staleRefresh]);

    expect(controller.state.selection.orgId).toBe('org-b');
    expect(controller.state.messages.map((item) => item.id)).toEqual(['org-b-message']);
    expect(controller.state.capabilities.conversationChannelThreads).toBe(false);
    controller.dispose();
  });

  it('drops a delayed thread response after selection changes', async () => {
    // risk: tenant isolation; a thread fetched for the old org cannot remain visible after switching
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [
      { messages: [message('org-a-secret', 1)], hasMore: false },
      { messages: [message('org-b-message', 2)], hasMore: false },
    ];
    const oldThread = new Deferred<ConversationChannelInteractionResult<ConversationChannelThreadPage>>();
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select(selection('org-a', 'server-a', 'channel-a'));
    controller.openThread({ serverId: 'server-a', channelId: 'channel-a', rootId: 'root-a' });
    await controller.threadPaneModel.load({ serverId: 'server-a', channelId: 'channel-a', rootId: 'root-a' });
    gateway.threadHandler = () => oldThread.promise;
    const staleThread = controller.threadPaneModel.load({ serverId: 'server-a', channelId: 'channel-a', rootId: 'root-a' });
    const published: ConversationServerChannelViewState[] = [];
    const unsubscribe = controller.subscribe((state) => published.push(state));
    const beforeSwitch = published.length;

    const switchSelection = controller.select(selection('org-b', 'server-b', 'channel-b'));
    const switchStates = published.slice(beforeSwitch);
    expect(switchStates.length).toBeGreaterThan(0);
    expect(switchStates.every((state) => state.selection.orgId === 'org-b'
      && !state.messages.some((item) => item.id === 'org-a-secret')
      && state.thread.root === null)).toBe(true);
    await switchSelection;
    oldThread.resolve({ supported: true, value: { root: message('root-a', 1), replies: [], hasMore: false, nextBefore: null, latestSeq: 1 } });
    await staleThread;

    expect(controller.state.threadRootId).toBeNull();
    expect(controller.state.thread.root).toBeNull();
    expect(controller.state.selection.orgId).toBe('org-b');
    unsubscribe();
    controller.dispose();
  });

  it('updates server and channel names without clearing timeline or paging state', async () => {
    // risk: data accuracy; a panel refresh that changes display names must not reset loaded history
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [message('m1', 1), message('m2', 2)], hasMore: true, nextBefore: 2 }];
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select({ ...selection('org-a', 'server-a', 'channel-a'), channelName: 'team', serverName: 'Organization' });
    controller.openThread({ serverId: 'server-a', channelId: 'channel-a', rootId: 'm1' });

    controller.updateSelectionNames({ channelName: 'team-renamed', serverName: 'Organization renamed' });

    expect(gateway.messageRequests).toHaveLength(1);
    expect(controller.state.selection).toMatchObject({ channelName: 'team-renamed', serverName: 'Organization renamed' });
    expect(controller.state.messages.map((item) => item.id)).toEqual(['m1', 'm2']);
    expect(controller.state.hasMore).toBe(true);
    expect(controller.state.threadRootId).toBe('m1');
    controller.dispose();
  });

  it('fetches capabilities once per org and refuses unsupported reactions and pins', async () => {
    // risk: irreversible side effects; unsupported capability flags must prevent mutation IPC calls
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [message('m1', 1)], hasMore: false }];
    gateway.capabilitiesValue = { conversationChannelThreads: false, conversationChannelReactions: false, conversationChannelPins: false };
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select(selection('org-a', 'server-a', 'channel-a'));
    await controller.select(selection('org-a', 'server-a', 'channel-b'));

    expect(gateway.capabilitiesRequests).toEqual(['org-a']);
    controller.openThread({ serverId: 'server-a', channelId: 'channel-b', rootId: 'm1' });
    expect(controller.state.threadRootId).toBeNull();
    expect(gateway.threadRequests).toHaveLength(0);
    expect(await controller.toggleReaction({ serverId: 'server-a', channelId: 'channel-b', messageId: 'm1', emoji: '👍', add: true })).toBe(false);
    expect(await controller.togglePin({ serverId: 'server-a', channelId: 'channel-b', messageId: 'm1', pinned: true })).toBe(false);
    expect(gateway.reactionRequests).toHaveLength(0);
    expect(gateway.pinRequests).toHaveLength(0);
    controller.dispose();
  });

  it('pages older history with the normalized before cursor and merges without duplicate messages', async () => {
    // risk: data accuracy; older pages must use the previous page cursor without duplicating boundary messages
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [
      { messages: [message('m2', 2), message('m3', 3)], hasMore: true, nextBefore: 2 },
      { messages: [message('m1', 1), message('m2', 2)], hasMore: false, nextBefore: null },
    ];
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select(selection('org-a', 'server-a', 'channel-a'));
    await controller.loadOlder();

    expect(gateway.messageRequests[1].cursor).toEqual({ before: 2, limit: 100 });
    expect(controller.state.messages.map((item) => item.id)).toEqual(['m1', 'm2', 'm3']);
    expect(controller.state.hasMore).toBe(false);
    expect(gateway.markReadRequests).toHaveLength(1);
    controller.dispose();
  });

  it('retains visible history while a live refresh is pending and merges the updated page', async () => {
    // risk: data accuracy; a live refresh must not blank the current channel while the newest page is loading
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [message('existing', 1)], hasMore: false }];
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select(selection('org-a', 'server-a', 'channel-a'));
    const refreshedPage = new Deferred<ConversationServerChannelMessagePage>();
    gateway.messageHandler = () => refreshedPage.promise;

    const refresh = controller.refresh();
    expect(controller.state.loading).toBe(true);
    expect(controller.state.messages.map((item) => item.id)).toEqual(['existing']);
    refreshedPage.resolve({ messages: [message('newest', 2)], hasMore: false, latestSeq: 2 });
    await refresh;

    expect(controller.state.messages.map((item) => item.id)).toEqual(['existing', 'newest']);
    controller.dispose();
  });

  it('selects Cloud empty and welcome states without carrying a previous channel', async () => {
    // risk: tenant isolation; an empty org and an empty channel must not display messages from a prior selection
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [], hasMore: false }, { messages: [], hasMore: false }];
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select(selection('org-a', 'server-a', null));
    expect(controller.state.selection.channelName).toBe('');
    expect(controller.state.messages).toEqual([]);
    expect(controller.state.selection.channelId).toBeNull();
    expect(controller.state.loading).toBe(false);
    await controller.select(selection('org-a', 'server-a', 'empty-channel', 'introductions'));
    expect(controller.state.selection.channelName).toBe('introductions');
    expect(controller.state.messages).toEqual([]);
    expect(controller.state.selection.channelId).toBe('empty-channel');
    expect(controller.state.loading).toBe(false);
    expect(controller.state.historyError).toBeNull();
    expect(gateway.messageRequests).toHaveLength(1);
    controller.dispose();
  });

  it('expires org capabilities after 60 seconds and refreshes them on panel reload', async () => {
    // risk: capability accuracy; stale thread/reaction/pin flags must expire and panel reloads must invalidate the cache
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [], hasMore: false }, { messages: [], hasMore: false }, { messages: [], hasMore: false }];
    const controller = new ConversationServerChannelViewController(gateway);
    try {
      await controller.select(selection('org-a', 'server-a', 'channel-a'));
      now.mockReturnValue(60_999);
      await controller.select(selection('org-a', 'server-a', 'channel-b'));
      expect(gateway.capabilitiesRequests).toEqual(['org-a']);

      now.mockReturnValue(61_000);
      await controller.select(selection('org-a', 'server-a', 'channel-c'));
      expect(gateway.capabilitiesRequests).toEqual(['org-a', 'org-a']);
      await controller.refreshCapabilities();
      expect(gateway.capabilitiesRequests).toEqual(['org-a', 'org-a', 'org-a']);
    } finally {
      controller.dispose();
      now.mockRestore();
    }
  });

  it('uses deployment capabilities and joined-server interaction scope for public channels', async () => {
    // risk: permissions; public interactions use the joined-server gate and never inherit an organization id
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [message('public-m1', 1)], hasMore: false }];
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select({ ...selection(null, 'public-server', 'public-channel'), serverVisibility: 'public' });

    expect(controller.state.capabilities).toEqual({
      conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true,
    });
    expect(gateway.capabilitiesRequests).toEqual([]);
    controller.openThread({ serverId: 'public-server', channelId: 'public-channel', rootId: 'public-m1' });
    await controller.threadPaneModel.load({ serverId: 'public-server', channelId: 'public-channel', rootId: 'public-m1' });
    expect(await controller.toggleReaction({ serverId: 'public-server', channelId: 'public-channel', messageId: 'public-m1', emoji: '👍', add: true })).toBe(true);

    expect(gateway.threadRequests[0]).toMatchObject({ serverId: 'public-server', channelId: 'public-channel', rootId: 'public-m1' });
    expect(gateway.threadRequests[0]).not.toHaveProperty('orgId');
    expect(gateway.reactionRequests[0]).not.toHaveProperty('orgId');
    controller.dispose();
  });

  it('routes thread replies, reactions, pins, and pages through the injected gateway with org scope', async () => {
    // risk: tenant isolation and irreversible side effects; interactions must use the selected organization scope
    const gateway = new FakeConversationServerChannelGateway();
    gateway.pages = [{ messages: [message('m1', 1)], hasMore: false }];
    const controller = new ConversationServerChannelViewController(gateway);
    await controller.select(selection('org-a', 'server-a', 'channel-a'));
    controller.openThread({ serverId: 'server-a', channelId: 'channel-a', rootId: 'm1' });
    await controller.threadPaneModel.load({ serverId: 'server-a', channelId: 'channel-a', rootId: 'm1' });
    expect(await controller.reply('  follow-up  ')).toBe(true);
    expect(await controller.toggleReaction({ serverId: 'server-a', channelId: 'channel-a', messageId: 'm1', emoji: '👍', add: true })).toBe(true);
    expect(await controller.togglePin({ serverId: 'server-a', channelId: 'channel-a', messageId: 'm1', pinned: true })).toBe(true);

    expect(gateway.threadRequests[0]).toMatchObject({ orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', rootId: 'm1' });
    expect(gateway.replyRequests[0]).toMatchObject({ orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', rootId: 'm1', body: 'follow-up' });
    expect(gateway.reactionRequests[0]).toMatchObject({ orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', messageId: 'm1' });
    expect(gateway.pinRequests[0]).toMatchObject({ orgId: 'org-a', serverId: 'server-a', channelId: 'channel-a', messageId: 'm1' });
    controller.dispose();
  });
});
