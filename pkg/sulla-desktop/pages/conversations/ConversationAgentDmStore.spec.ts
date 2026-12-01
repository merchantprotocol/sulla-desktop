// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type {
  ConversationAgentDmEntry,
  ConversationAgentDmListOutcome,
  ConversationAgentDmMessagesOutcome,
  ConversationAgentDmMessagesRequest,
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
