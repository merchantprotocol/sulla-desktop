// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { NoAgentInboxTargetError } from '../../../services/AgentInboxReceiverResolver';
import { PeerInboxMessageHandler, type PeerInboxPort } from '../../../services/PeerInboxMessageHandler';
import { PeerReplyResolver } from '../../../services/PeerReplyResolver';
import type { AgentInboxEntry } from '../../../services/AgentInbox';

// Epic "Stop the silent wake loop" · acceptance list asked by Jonathon on 2026-12-23 · S4

const THREADS: Record<string, string> = { 'agent-a': 'thread-a', 'agent-b': 'thread-b' };

function harness(resolve: (channel: string) => { channel: string; threadId: string; agentId: string }) {
  const woken: AgentInboxEntry[] = [];
  const stored: AgentInboxEntry[] = [];
  const inbox: PeerInboxPort = {
    receive: async(entry) => { woken.push(entry); return 'delivered' },
    queue: async(entry) => { stored.push(entry); return true },
  };
  const handler = new PeerInboxMessageHandler({
    inbox:         () => inbox,
    resolver:      () => ({ resolve: async(channel: string) => resolve(channel) }) as any,
    emit:          () => undefined,
    receiptStatus: () => ({ status: 'delivered' }),
  });
  return { handler, woken, stored };
}

function peerData(id: string, from: string, to: string, inReplyTo?: string) {
  return {
    envelope: {
      from, kind: 'peer', body: 'ack', senderChannel: from, senderThreadId: THREADS[from], targetId: THREADS[to],
      ids: { messageId: id, ...(inReplyTo ? { peerExchange: { inReplyTo } } : {}) },
    },
  };
}

describe('two agents acknowledging each other', () => {
  // Story: Two agents that keep thanking each other stop waking one another after 3 round trips
  // Asked: 2026-12-23 · Source: S4 of the epic acceptance list (agents burned quota acking each other)
  // Catches: an ack ping-pong that wakes both sides forever
  it('wakes on hops 1-5 and delivers hop 6 as read-only context', async() => {
    const { handler, woken, stored } = harness(channel => ({ channel, threadId: THREADS[channel], agentId: channel }));
    const resolver = new PeerReplyResolver();

    // Agent A opens; each woken receiver answers the message that woke it (what its real reply carries).
    let next: { id: string; from: string; to: string; inReplyTo?: string } | null = { id: 'm1', from: 'agent-a', to: 'agent-b' };
    for (let guard = 0; next && guard < 30; guard++) {
      const sent = next as { id: string; from: string; to: string; inReplyTo?: string };
      next = null;
      const before = woken.length;
      await handler.handle(sent.to, peerData(sent.id, sent.from, sent.to, sent.inReplyTo));
      if (woken.length > before) {
        const received = woken[woken.length - 1];
        // The woken agent's last input is the inbox message, so its reply names it.
        const inReplyTo = resolver.inReplyTo([{ role: 'user', content: 'x', metadata: { source: 'agent_inbox', inboxMessageIds: [received.envelope.ids.messageId], inboxMessageKinds: ['peer'] } }]);
        next = { id: `m${ guard + 2 }`, from: sent.to, to: sent.from, inReplyTo };
      }
    }

    expect(woken).toHaveLength(5); // hops 1..5 woke their receiver
    expect(stored).toHaveLength(1); // hop 6 is stored, not woken
    expect(stored[0].envelope.ids.peerExchange).toMatchObject({ hop: 6, contextOnly: true });
    expect(woken.map(entry => entry.envelope.ids.peerExchange?.hop)).toEqual([1, 2, 3, 4, 5]);
  });

  // Catches: a sender lowering its own hop count by omitting or lying about the reply link
  it('does not trust a sender-supplied hop count', async() => {
    const { handler, woken } = harness(channel => ({ channel, threadId: THREADS[channel], agentId: channel }));
    const data = peerData('m1', 'agent-a', 'agent-b');
    (data.envelope.ids as any).peerExchange = { hop: 1, contextOnly: false };
    await handler.handle('agent-b', data);
    expect(woken[0].envelope.ids.peerExchange?.hop).toBe(1);
    const lie = peerData('m2', 'agent-a', 'agent-b', 'm1'); // same direction as m1: not a reply
    (lie.envelope.ids as any).peerExchange.hop = 1;
    await handler.handle('agent-b', lie);
    expect(woken[1].envelope.ids.peerExchange?.hop).toBe(1);
  });

  // Story: A fresh message (new human/manager input) is never suppressed by an old exchange
  // Asked: 2026-12-23 · Source: S4
  // Catches: the hop limit blocking a genuinely new message between the same two agents
  it('a fresh message after a suppressed exchange wakes the receiver again', async() => {
    const { handler, woken } = harness(channel => ({ channel, threadId: THREADS[channel], agentId: channel }));
    let id = 0;
    let last = '';
    let from = 'agent-a';
    for (let hop = 1; hop <= 6; hop++) {
      const to = from === 'agent-a' ? 'agent-b' : 'agent-a';
      const current = `m${ ++id }`;
      await handler.handle(to, peerData(current, from, to, last || undefined));
      last = current;
      from = to;
    }
    expect(woken).toHaveLength(5);
    await handler.handle('agent-b', peerData('fresh', 'agent-a', 'agent-b'));
    expect(woken).toHaveLength(6);
    expect(woken[5].envelope.ids.peerExchange?.hop).toBe(1);
  });
});

describe('a "Peer message was not delivered" notice', () => {
  // Story: A sender told its message was not delivered is woken once, not on every repeat
  // Asked: 2026-12-23 · Source: S4 of the epic acceptance list
  // Catches: the notice waking its sender again for the same original message or an identical resend
  it('wakes the sender once per original message and stores repeats without waking', async() => {
    const { handler, woken, stored } = harness(() => { throw new NoAgentInboxTargetError('agent-x', 'nobody') });
    const original = peerData('m1', 'agent-a', 'agent-b');
    await handler.handle('agent-x', original);
    await handler.handle('agent-x', original); // redelivered original
    await handler.handle('agent-x', peerData('m2', 'agent-a', 'agent-b')); // identical resend, new id

    expect(woken).toHaveLength(1);
    expect(woken[0].target).toMatchObject({ channel: 'agent-a', threadId: 'thread-a' });
    expect(woken[0].envelope.body).toContain('Peer message was not delivered');
    expect(stored).toHaveLength(2);
    expect(stored.every(entry => entry.envelope.ids.readOnlyContext === true)).toBe(true);
  });
});
