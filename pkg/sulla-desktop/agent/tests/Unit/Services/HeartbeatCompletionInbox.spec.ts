// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentCompletionInboxService } from '../../../app/Services/AgentCompletionInboxService';
import { HeartbeatCompletionInbox } from '../../../app/Services/HeartbeatCompletionInbox';

const entry = (jobId: string) => ({ jobId, taskIndex: 0, results: [{ label: jobId, status: 'completed', output: 'done', threadId: `t-${ jobId }` }] }) as any;
const setup = (acknowledge: (e: any) => Promise<void> = async () => {}) => {
  const service = new AgentCompletionInboxService({ register() {}, dispatch() {} } as any, {} as any);
  const inbox = new HeartbeatCompletionInbox(service, { acknowledge });
  return { service, inbox };
};

// Story: A child agent's completion reaches Heartbeat even if a Heartbeat run fails or is interrupted
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton, "nothing lost")
// Catches: completions being consumed on read, so a crashed/failed run loses finished-work reports
describe('Heartbeat completion inbox keeps entries until ack', () => {
  it('peeking does not consume: the same batch is seen again after a failed run', async () => {
    const { service, inbox } = setup();
    service.enqueueQuietly('heartbeat', 'heartbeat', entry('a'));
    service.enqueueQuietly('heartbeat', 'heartbeat', entry('b'));
    expect((await inbox.peekBatch(10)).map((e: any) => e.jobId)).toEqual(['a', 'b']);
    expect(await inbox.hasPending()).toBe(true);
    expect((await inbox.peekBatch(10)).map((e: any) => e.jobId)).toEqual(['a', 'b']);
  });

  it('ack removes only the acknowledged entries', async () => {
    const { service, inbox } = setup();
    service.enqueueQuietly('heartbeat', 'heartbeat', entry('a'));
    service.enqueueQuietly('heartbeat', 'heartbeat', entry('b'));
    const [first] = await inbox.peekBatch(1);
    await inbox.ack([first.id]);
    expect((await inbox.peekBatch(10)).map((e: any) => e.jobId)).toEqual(['b']);
    await inbox.ack((await inbox.peekBatch(10)).map(e => e.id));
    expect(await inbox.hasPending()).toBe(false);
  });

  it('a failing durable ack leaves the whole batch queued for retry', async () => {
    let fail = true;
    const { service, inbox } = setup(async () => { if (fail) throw new Error('db down') });
    service.enqueueQuietly('heartbeat', 'heartbeat', entry('a'));
    const ids = (await inbox.peekBatch(10)).map(e => e.id);
    await expect(inbox.ack(ids)).rejects.toThrow('db down');
    expect(await inbox.hasPending()).toBe(true);
    fail = false;
    await inbox.ack(ids);
    expect(await inbox.hasPending()).toBe(false);
  });

  it('completions addressed to a legacy heartbeat_<ts> thread land in the one stable inbox', async () => {
    const { service, inbox } = setup();
    service.enqueueQuietly('heartbeat', 'heartbeat_1798066145734', entry('legacy'));
    expect((await inbox.peekBatch(10)).map((e: any) => e.jobId)).toEqual(['legacy']);
  });
});

// Story: A message sent to <channel:heartbeat> is stored durably before Heartbeat wakes, and survives until the run acks it
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton, "nothing lost")
// Catches: a channel message vanishing when the running Heartbeat fails or when it arrives mid-run
describe('Heartbeat channel messages share the durable inbox', () => {
  const message = (id: string, queuedAtMs: number, channel = 'heartbeat') => ({
    envelope: { ids: { messageId: id }, kind: 'peer', body: id } as any,
    target: { channel }, queuedAtMs,
  });
  const store = () => {
    const rows = new Map<string, any>();
    return {
      rows,
      enqueue: async (entry: any) => { if (rows.has(entry.envelope.ids.messageId)) return false; rows.set(entry.envelope.ids.messageId, entry); return true },
      peekPending: async () => [...rows.values()],
      acknowledgeIds: async (_target: any, ids: string[]) => { ids.forEach(id => rows.delete(id)) },
    };
  };
  const build = (messages = store()) => {
    const service = new AgentCompletionInboxService({ register() {}, dispatch() {} } as any, {} as any);
    return { messages, service, inbox: new HeartbeatCompletionInbox(service, { acknowledge: async () => {} }, messages) };
  };

  it('enqueues durably onto the one heartbeat thread, once per message id', async () => {
    const { inbox, messages } = build();
    expect(await inbox.enqueueChannelMessage(message('m1', 1, 'heartbeat') as any)).toBe(true);
    expect(await inbox.enqueueChannelMessage(message('m1', 1, 'heartbeat') as any)).toBe(false);
    expect(messages.rows.get('m1').target).toMatchObject({ channel: 'heartbeat', threadId: 'heartbeat' });
    await expect(inbox.enqueueChannelMessage(message('m2', 1, 'sulla-desktop') as any)).rejects.toThrow();
  });

  it('delivers messages and completions together in arrival order and keeps both until ack', async () => {
    const { inbox, service } = build();
    await inbox.enqueueChannelMessage(message('m1', 10) as any);
    service.enqueueQuietly('heartbeat', 'heartbeat', { ...entry('job-a'), queuedAtMs: 5 });
    service.enqueueQuietly('heartbeat', 'heartbeat', { ...entry('job-b'), queuedAtMs: 20 });
    const batch = await inbox.peekBatch(10);
    expect(batch.map(e => e.id)).toEqual(['completion:job-a:0', 'm1', 'completion:job-b:0']);
    expect(await inbox.hasPending()).toBe(true);
    await inbox.ack(['m1', 'completion:job-a:0']);
    expect((await inbox.peekBatch(10)).map(e => e.id)).toEqual(['completion:job-b:0']);
    await inbox.ack(['completion:job-b:0']);
    expect(await inbox.hasPending()).toBe(false);
  });

  it('a message alone is enough to report pending work', async () => {
    const { inbox } = build();
    await inbox.enqueueChannelMessage(message('m1', 1) as any);
    expect(await inbox.hasPending()).toBe(true);
  });
});
