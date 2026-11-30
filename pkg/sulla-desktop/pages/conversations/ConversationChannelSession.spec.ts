// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// Carries the behaviour the deleted ConversationServerChannelView/ComposerBox specs guarded onto the class that now owns it.

import { describe, expect, it, vi } from 'vitest';
import type { ConversationChannelMessage } from '../../shared/conversationChannelContract';
import { ConversationChannelComposer } from './ConversationChannelComposer';
import { ConversationChannelSession } from './ConversationChannelSession';
import type { ConversationServerChannelMessagePage, ConversationServerChannelViewGateway } from './ConversationServerChannelViewController';
import type { ConversationChannel, ConversationServer } from './ConversationServersData';

type MessagesInput = Parameters<ConversationServerChannelViewGateway['messages']>[0];

const orgServer: ConversationServer = { id: 'org', name: 'Org', visibility: 'organization', orgId: 'org-id', ownerUserId: 'owner', notificationDefault: 'all' };
const publicServer: ConversationServer = { id: 'pub', name: 'Pub', visibility: 'public', ownerUserId: 'owner', notificationDefault: 'all' };
const channels = (serverId: string): ConversationChannel[] => [
  { id: 'a', serverId, name: 'alpha', kind: 'text', private: false, notificationLevel: 'all' },
  { id: 'b', serverId, name: 'beta', kind: 'text', private: false, notificationLevel: 'all' },
];
const message = (id: string, seq: number): ConversationChannelMessage => ({ id, seq, authorUserId: 'u', authorAgentId: null, kind: 'text', body: id, createdAt: '2026-11-29T10:00:00.000Z' });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

class FakeGateway implements ConversationServerChannelViewGateway {
  messageRequests: MessagesInput[] = [];
  sent: { serverId: string; channelId: string; body: string }[] = [];
  capabilityReads: string[] = [];
  messagesHandler: (input: MessagesInput) => Promise<ConversationServerChannelMessagePage> = async () => ({ messages: [message('m1', 1)], hasMore: false });
  sendHandler: () => Promise<void> = async () => undefined;

  messages(input: MessagesInput): Promise<ConversationServerChannelMessagePage> { this.messageRequests.push(input); return this.messagesHandler(input); }
  async sendMessage(input: { serverId: string; channelId: string; body: string }): Promise<void> { this.sent.push({ serverId: input.serverId, channelId: input.channelId, body: input.body }); await this.sendHandler(); }
  async markRead(): Promise<void> { return undefined; }
  async capabilities(orgId: string) { this.capabilityReads.push(orgId); return { conversationChannelThreads: true, conversationChannelReactions: true, conversationChannelPins: true }; }
  async listThread(): Promise<never> { throw new Error('unused'); }
  async postReply(): Promise<never> { throw new Error('unused'); }
  async addReaction(): Promise<never> { throw new Error('unused'); }
  async removeReaction(): Promise<never> { throw new Error('unused'); }
  async pin(): Promise<never> { throw new Error('unused'); }
  async unpin(): Promise<never> { throw new Error('unused'); }
}

function open(gateway = new FakeGateway(), server = orgServer, refreshUnread = vi.fn(async () => undefined)) {
  const session = new ConversationChannelSession(gateway, new ConversationChannelComposer(), refreshUnread);
  session.select(server, channels(server.id), 'a', 'inbox-org');
  return { session, gateway, refreshUnread };
}

describe('ConversationChannelSession', () => {
  it('does not reselect or refetch when the page re-renders with the same ids', async () => {
    // risk: data accuracy; a parent refresh must not wipe the open history or reload it
    const { session, gateway } = open();
    await settle();
    session.select({ ...orgServer }, channels('org'), 'a', 'inbox-org');
    session.select({ ...orgServer }, channels('org'), 'a', 'inbox-org');
    await settle();
    expect(gateway.messageRequests).toHaveLength(1);
    expect(session.state.view.messages.map(item => item.id)).toEqual(['m1']);
  });

  it('keeps a separate draft per channel across switches', async () => {
    // risk: data loss/privacy; text typed for one channel must never appear in another
    const { session } = open();
    session.updateDraft('for alpha');
    session.select(orgServer, channels('org'), 'b', 'inbox-org');
    expect(session.state.draft).toBe('');
    session.updateDraft('for beta');
    session.select(orgServer, channels('org'), 'a', 'inbox-org');
    expect(session.state.draft).toBe('for alpha');
  });

  it('sends once to the channel it was typed in and clears only that unchanged draft', async () => {
    // risk: irreversible side effect/privacy; a double Enter must not double-post, and nothing goes to a newly opened channel
    const gateway = new FakeGateway();
    let finish!: () => void;
    gateway.sendHandler = () => new Promise<void>(resolve => { finish = resolve; });
    const { session } = open(gateway);
    await settle();
    session.updateDraft('hello');
    const sending = session.send('hello', true);
    void session.send('hello', true);
    expect(session.state.sending).toBe(true);
    finish();
    await sending;
    expect(gateway.sent).toEqual([{ serverId: 'org', channelId: 'a', body: 'hello' }]);
    expect(session.state.draft).toBe('');
  });

  it('keeps the draft and shows an error when the send fails, and never sends offline', async () => {
    // risk: data loss; a failed or offline send must leave the text for a retry
    const gateway = new FakeGateway();
    gateway.sendHandler = async () => { throw new Error('500'); };
    const { session } = open(gateway);
    await settle();
    session.updateDraft('keep me');
    await session.send('keep me', false);
    expect(gateway.sent).toHaveLength(0);
    await session.send('keep me', true);
    expect(session.state.sendError).toBe('Could not send this message. Try again.');
    expect(session.state.draft).toBe('keep me');
  });

  it('treats a refused public channel read as "join to read", not as a history failure', async () => {
    // risk: access control/UX; a non-member sees the Join prompt, while a real outage still shows Retry
    const gateway = new FakeGateway();
    gateway.messagesHandler = async () => { throw new Error('Request failed (404)'); };
    const { session } = open(gateway, publicServer);
    await settle();
    expect(session.state.joinRequired).toBe(true);

    gateway.messagesHandler = async () => { throw new Error('Request failed (500)'); };
    session.retryHistory();
    await settle();
    expect(session.state.joinRequired).toBe(false);
    expect(session.state.view.historyError).toBe('Could not load channel messages.');
  });

  it('never locks the composer for a known member, even when Cloud refuses the read of an empty channel', async () => {
    // risk: access control/UX; the server owner saw "Join Sulla Community" on their own server
    const gateway = new FakeGateway();
    gateway.messagesHandler = async () => { throw new Error('Request failed (403)'); };
    const { session } = open(gateway, publicServer);
    session.setViewerJoined(true);
    await settle();
    expect(session.state.view.messages).toHaveLength(0);
    expect(session.state.joinRequired).toBe(false);

    // The same refusal for a viewer who isn't a member still offers Join.
    session.setViewerJoined(false);
    expect(session.state.joinRequired).toBe(true);
  });

  it('does not treat an empty channel history as "not joined"', async () => {
    // risk: access control/UX; a brand-new channel with no messages must stay postable
    const gateway = new FakeGateway();
    gateway.messagesHandler = async () => ({ messages: [], hasMore: false });
    const { session } = open(gateway, publicServer);
    await settle();
    expect(session.state.view.messages).toHaveLength(0);
    expect(session.state.joinRequired).toBe(false);
  });

  it('never asks an organization server to join on a refused read', async () => {
    // risk: access control; org membership is not self-service, so a 404 there is a plain error
    const gateway = new FakeGateway();
    gateway.messagesHandler = async () => { throw new Error('Request failed (404)'); };
    const { session } = open(gateway, orgServer);
    await settle();
    expect(session.state.joinRequired).toBe(false);
    expect(session.state.view.historyError).toBe('Could not load channel messages.');
  });

  it('re-reads organization capabilities after the server list reloads', async () => {
    // risk: permissions; a role change must update which actions the channel offers
    const { session, gateway } = open();
    await settle();
    const before = gateway.capabilityReads.length;
    session.serverReloaded();
    await settle();
    expect(gateway.capabilityReads.length).toBe(before + 1);
    expect(gateway.capabilityReads.at(-1)).toBe('org-id');
  });

  it('refreshes the open history on a live change for it, and only unread counts for another channel', async () => {
    // risk: data accuracy; live events must update the right place without reloading everything
    const { session, gateway, refreshUnread } = open();
    await settle();
    session.channelChanged('a');
    await settle();
    expect(gateway.messageRequests).toHaveLength(2);
    session.channelChanged('b');
    await settle();
    expect(refreshUnread).toHaveBeenCalledWith('org');
    expect(gateway.messageRequests).toHaveLength(2);
    session.channelChanged('elsewhere');
    await settle();
    expect(refreshUnread).toHaveBeenCalledTimes(1);
  });
});
