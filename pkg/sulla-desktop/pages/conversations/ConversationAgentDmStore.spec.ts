// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type {
  ConversationAgentDmEntry,
  ConversationAgentDmHumanMessageRequest,
  ConversationAgentDmListOutcome,
  ConversationAgentDmMessagesOutcome,
  ConversationAgentDmMessagesRequest,
  ConversationAgentDmSendOutcome,
} from '../../shared/conversationAgentDmViewContract';
import type { ConversationA2aMessage } from '../../shared/conversationServerA2a';
import { ConversationAgentDmStore, type ConversationAgentDmIpc } from './ConversationAgentDmStore';

const entry = (dmId: string, scopeId = 'org-acme'): ConversationAgentDmEntry => ({
  dmId, scopeType: 'org', scopeId, scopeName: 'Acme', agents: [], latestSeq: 1,
});
const message = (id: string, seq: number): ConversationA2aMessage => ({
  id, seq, authorUserId: 'user-ann', authorAgentId: 'reg-scout', kind: 'a2a', body: `body ${ id }`, createdAt: '2026-12-01T15:00:00.000Z',
  recipientAgentId: 'reg-ledger', originDeviceId: 'device-a', clientMessageId: `client-${ id }`, a2aHopCount: 1,
});

/** A main process fake: answers with whatever list and message pages the test sets. */
class FakeMain implements ConversationAgentDmIpc {
  list: () => Promise<ConversationAgentDmListOutcome>;
  pages = new Map<string, ConversationAgentDmMessagesOutcome>();
  readonly requests: ConversationAgentDmMessagesRequest[] = [];
  private listener: ((dmId: string) => void) | null = null;

  constructor(dms: ConversationAgentDmEntry[]) {
    this.list = async() => ({ ok: true, dms: [...this.dms] });
    this.dms = dms;
  }

  dms: ConversationAgentDmEntry[];

  /** When set, answers like Cloud route 4: ascending seq after the cursor, 100 per page. */
  history: ConversationA2aMessage[] | null = null;

  async messages(request: ConversationAgentDmMessagesRequest): Promise<ConversationAgentDmMessagesOutcome> {
    this.requests.push(request);
    if (this.history) {
      const after = request.after ?? 0;
      const rest = this.history.filter(row => row.seq > after);
      return { ok: true, dmId: request.dmId, messages: rest.slice(0, 100), hasMore: rest.length > 100, latestSeq: this.history.length };
    }
    return this.pages.get(request.dmId) ?? { ok: false, reason: 'unavailable' };
  }

  readonly sends: ConversationAgentDmHumanMessageRequest[] = [];
  sendReplies: ConversationAgentDmSendOutcome[] = [];

  async send(request: ConversationAgentDmHumanMessageRequest): Promise<ConversationAgentDmSendOutcome> {
    this.sends.push(request);
    return this.sendReplies.shift() ?? { ok: false, code: 'cloud_unreachable', retriable: true, outcome: 'unknown', clientMessageId: request.clientMessageId };
  }

  onChanged(listener: (dmId: string) => void): () => void {
    this.listener = listener;
    return () => { this.listener = null };
  }

  nudge(dmId: string): void { this.listener?.(dmId) }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('ConversationAgentDmStore', () => {
  it('removes a DM and closes it when Cloud answers 404 for its messages (an owner left the scope)', async() => {
    // risk: permissions; once Cloud stops showing a DM the human must not keep reading it
    const main = new FakeMain([entry('dm-a'), entry('dm-b')]);
    const store = new ConversationAgentDmStore(main);
    await store.start();
    main.pages.set('dm-a', { ok: true, dmId: 'dm-a', messages: [message('m1', 1)], hasMore: false, latestSeq: 1 });
    await store.open('dm-a');
    expect(store.messagesFor('dm-a').map(row => row.id)).toEqual(['m1']);

    main.pages.set('dm-a', { ok: false, reason: 'gone' });
    await store.open('dm-a');

    expect(store.state.dms.map(dm => dm.dmId)).toEqual(['dm-b']);
    expect(store.state.selectedDmId).toBeNull();
    expect(store.messagesFor('dm-a')).toEqual([]);
  });

  it('drops a DM that vanishes from the list on a live nudge, with its messages', async() => {
    // risk: permissions; the list is Cloud's word on what the session may read
    const main = new FakeMain([entry('dm-a'), entry('dm-b')]);
    const store = new ConversationAgentDmStore(main);
    await store.start();
    main.pages.set('dm-a', { ok: true, dmId: 'dm-a', messages: [message('m1', 1)], hasMore: false, latestSeq: 1 });
    await store.open('dm-a');

    main.dms = [entry('dm-b')];
    main.nudge('dm-a');
    await settle();

    expect(store.state.dms.map(dm => dm.dmId)).toEqual(['dm-b']);
    expect(store.state.selectedDmId).toBeNull();
    expect(store.state.messages).toEqual({});
  });

  it('a nudge for the open DM appends only messages after the last seq', async() => {
    // risk: data accuracy; live refresh must neither drop nor duplicate messages
    const main = new FakeMain([entry('dm-a')]);
    const store = new ConversationAgentDmStore(main);
    await store.start();
    main.pages.set('dm-a', { ok: true, dmId: 'dm-a', messages: [message('m1', 1), message('m2', 2)], hasMore: false, latestSeq: 2 });
    await store.open('dm-a');

    main.pages.set('dm-a', { ok: true, dmId: 'dm-a', messages: [message('m2', 2), message('m3', 3)], hasMore: false, latestSeq: 3 });
    main.nudge('dm-a');
    await settle();

    expect(main.requests.at(-1)).toEqual({ dmId: 'dm-a', after: 2 });
    expect(store.messagesFor('dm-a').map(row => row.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('opens a long DM on its newest page, offers older history, and loading older reaches the first message', async() => {
    // risk: data accuracy; no part of a long agent conversation may be silently unreachable
    const main = new FakeMain([{ ...entry('dm-long'), latestSeq: 250 }]);
    main.history = Array.from({ length: 250 }, (_, index) => message(`m${ index + 1 }`, index + 1));
    const store = new ConversationAgentDmStore(main);
    await store.start();

    await store.open('dm-long');
    expect(store.messagesFor('dm-long').map(row => row.seq)).toEqual(Array.from({ length: 100 }, (_, index) => index + 151));
    expect(store.hasOlder('dm-long')).toBe(true);

    await store.loadOlder();
    await store.loadOlder();

    const seqs = store.messagesFor('dm-long').map(row => row.seq);
    expect(seqs).toEqual(Array.from({ length: 250 }, (_, index) => index + 1));
    expect(store.messagesFor('dm-long')[0].id).toBe('m1');
    expect(store.hasOlder('dm-long')).toBe(false);
  });

  it('catches up past 1,000 new messages without stopping early', async() => {
    // risk: data accuracy; live catch-up must not truncate a burst of messages
    const main = new FakeMain([{ ...entry('dm-burst'), latestSeq: 1 }]);
    main.history = [message('m1', 1)];
    const store = new ConversationAgentDmStore(main);
    await store.start();
    await store.open('dm-burst');

    main.history = Array.from({ length: 1_501 }, (_, index) => message(`m${ index + 1 }`, index + 1));
    main.nudge('dm-burst');
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(store.messagesFor('dm-burst').length).toBe(1_501);
    expect(store.messagesFor('dm-burst').at(-1)?.id).toBe('m1501');
  });

  it('keeps the list on a transient failure but clears it when signed out', async() => {
    // risk: sign-in; a signed-out session must not leave readable DMs on screen
    const main = new FakeMain([entry('dm-a')]);
    const store = new ConversationAgentDmStore(main);
    await store.start();

    main.list = async() => ({ ok: false, reason: 'unavailable' });
    await store.load();
    expect(store.state.dms.map(dm => dm.dmId)).toEqual(['dm-a']);

    main.list = async() => ({ ok: false, reason: 'signed_out' });
    await store.load();
    expect(store.state.dms).toEqual([]);
  });
});

const owned = (dmId: string, ownerA = 'user-jon', ownerB = 'user-ann'): ConversationAgentDmEntry => ({
  dmId, scopeType: 'org', scopeId: 'org-acme', scopeName: 'Acme', latestSeq: 0, localRegistrationIds: ['reg-mac'],
  agents: [
    { registrationId: 'reg-mac', displayName: 'Mac', ownerUserId: ownerA, ownerDisplayName: 'Jon', deviceId: 'device-a', deviceLabel: null },
    { registrationId: 'reg-imac', displayName: 'iMac', ownerUserId: ownerB, ownerDisplayName: 'Ann', deviceId: 'device-b', deviceLabel: null },
  ],
});
const humanRow = (id: string, seq: number, body: string): ConversationA2aMessage => ({
  id, seq, authorUserId: 'user-jon', authorAgentId: null, authorKind: 'human', kind: 'text', body, createdAt: '2026-12-01T15:00:00.000Z',
  recipientAgentId: 'reg-imac', originDeviceId: 'device-a', clientMessageId: 'k', a2aHopCount: 0,
});

async function openedStore(dm: ConversationAgentDmEntry) {
  const main = new FakeMain([dm]);
  main.pages.set(dm.dmId, { ok: true, dmId: dm.dmId, messages: [], hasMore: false, latestSeq: 0 });
  let ids = 0;
  const store = new ConversationAgentDmStore(main, undefined, () => `key-${ ++ids }`);
  await store.start();
  await store.open(dm.dmId);
  return { main, store };
}

describe('ConversationAgentDmStore human send', () => {
  it('an owner sends to the remote participant; the stored row appears and the draft clears', async() => {
    // risk: data accuracy; the human message reaches the iMac agent and shows as sent
    const { main, store } = await openedStore(owned('dm-1'));
    store.updateDraft('  hello iMac  ');
    main.sendReplies.push({ ok: true, message: humanRow('m1', 1, 'hello iMac'), replayed: false });

    expect(await store.send(store.draft('dm-1'), 'user-jon')).toBe(true);

    expect(main.sends).toEqual([{ dmId: 'dm-1', recipientAgentId: 'reg-imac', body: 'hello iMac', clientMessageId: 'key-1' }]);
    expect(store.messagesFor('dm-1').map(row => row.id)).toEqual(['m1']);
    expect(store.draft('dm-1')).toBe('');
    expect(store.state.sendError).toBeNull();
  });

  it('a user who owns neither agent cannot send', async() => {
    // risk: permissions; read-along viewers never post into another pair's DM
    const { main, store } = await openedStore(owned('dm-1', 'user-ann', 'user-bo'));
    expect(store.canSend(store.selected()!, 'user-jon')).toBe(false);
    expect(await store.send('hello', 'user-jon')).toBe(false);
    expect(main.sends).toEqual([]);
  });

  it('a retry of the same text reuses the first clientMessageId; new text gets a new one', async() => {
    // risk: duplicate side effect; resending after an unconfirmed send must not store the message twice
    const { main, store } = await openedStore(owned('dm-1'));
    expect(await store.send('hello', 'user-jon')).toBe(false);
    expect(store.state.sendError).not.toBeNull();
    main.sendReplies.push({ ok: true, message: humanRow('m1', 1, 'hello'), replayed: true });
    expect(await store.send('hello', 'user-jon')).toBe(true);
    await store.send('second', 'user-jon');

    expect(main.sends.map(send => send.clientMessageId)).toEqual(['key-1', 'key-1', 'key-2']);
  });

  it('keeps the draft and shows a distinct error for each Cloud refusal', async() => {
    // risk: permissions; a refused send is visible and never looks sent
    const { main, store } = await openedStore(owned('dm-1'));
    store.updateDraft('hello');
    const errors = new Set<string | null>();
    for (const code of ['not_member', 'public_scope', 'body_length', 'not_owner', 'invalid_recipient'] as const) {
      main.sendReplies.push({ ok: false, code, httpStatus: 403, retriable: false });
      expect(await store.send('hello', 'user-jon')).toBe(false);
      errors.add(store.state.sendError);
    }
    expect(errors.size).toBe(5);
    expect(errors.has(null)).toBe(false);
    expect(store.draft('dm-1')).toBe('hello');
    expect(store.messagesFor('dm-1')).toEqual([]);
  });

  it('removes the DM when Cloud says it no longer exists', async() => {
    // risk: permissions; a DM the user lost access to leaves the view
    const { main, store } = await openedStore(owned('dm-1'));
    main.sendReplies.push({ ok: false, code: 'dm_not_found', httpStatus: 404, retriable: false });
    await store.send('hello', 'user-jon');
    expect(store.state.dms).toEqual([]);
  });

  it('blocks empty and over-4000-character text before it leaves the renderer', async() => {
    // risk: data accuracy; the composer limit matches Cloud's 1..4000 rule
    const { main, store } = await openedStore(owned('dm-1'));
    expect(await store.send('   ', 'user-jon')).toBe(false);
    expect(await store.send('x'.repeat(4001), 'user-jon')).toBe(false);
    main.sendReplies.push({ ok: true, message: humanRow('m1', 1, 'x'), replayed: false });
    expect(await store.send('x'.repeat(4000), 'user-jon')).toBe(true);
    expect(main.sends.map(send => send.body.length)).toEqual([4000]);
  });
});
