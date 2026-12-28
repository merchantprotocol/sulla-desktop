// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S1, live acceptance 2026-12-23): a burst of full-thread snapshot saves queued behind
// another write collapses into the newest snapshot, but only when writing the newest alone stores
// exactly what writing them all in order would. The newest content always lands; nothing is lost
// or reordered around another writer.
import { describe, expect, it } from 'vitest';

import { threadStateToRows, type ChatThreadState } from '../../../database/models/ConversationThreadStore';
import { ConversationThreadSnapshotCoalescer } from '../../../database/models/ConversationThreadSnapshotCoalescer';
import { ConversationThreadWriteQueue } from '../../../database/models/ConversationThreadWriteQueue';

/** Wires the coalescer exactly as ConversationThreadStore does and records what reaches the database. */
class CoalescerHarness {
  readonly queue = new ConversationThreadWriteQueue();
  readonly coalescer = new ConversationThreadSnapshotCoalescer(this.queue, (threadId, state) =>
    threadStateToRows(threadId, state).map(row => ({ id: row.id, meta: row.meta, superseded: row.payload?.superseded === true })));
  readonly written: string[][] = [];
  private releaseBlocker!: () => void;

  /** Holds the thread's queue with an unrelated write (an append) so later snapshots wait behind it. */
  block(threadId = 'T'): Promise<unknown> {
    const gate = new Promise<void>((resolve) => { this.releaseBlocker = resolve });
    return this.queue.run([threadId], () => gate);
  }

  unblock(): void { this.releaseBlocker() }

  save(snapshot: ChatThreadState, threadId = 'T'): Promise<string> {
    return this.coalescer.save(threadId, snapshot, async(latest) => {
      this.written.push((latest.thread.messages as any[]).map(message => `${ message.id }=${ message.text }`));
      return `header:${ this.written.length }`;
    });
  }

  static state(messages: Array<Record<string, unknown>>, extra: Partial<ChatThreadState> = {}): ChatThreadState {
    return { thread: { id: 'T', title: 'Chat', messages: messages.map(m => ({ kind: 'user', createdAt: 1, ...m })) }, ...extra } as ChatThreadState;
  }
}

describe('ConversationThreadSnapshotCoalescer (A14 S1 snapshot bursts)', () => {
  it('collapses a queued burst into one write of the newest snapshot', async() => {
    // risk: data accuracy + lock pile-up — N queued saves must become one write that stores the newest text
    const harness = new CoalescerHarness();
    const blocker = harness.block();
    const saves = [
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'h' }])),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'he' }])),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'hel' }, { id: 'm2', text: 'x' }])),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'hello' }, { id: 'm2', text: 'xy' }])),
    ];
    harness.unblock();
    await blocker;
    const receipts = await Promise.all(saves);
    expect(harness.written).toEqual([['m1=hello', 'm2=xy']]);
    // Every caller gets the receipt of the write that stored its content.
    expect(new Set(receipts)).toEqual(new Set(['header:1']));
  });

  it('starts a snapshot at once when nothing is queued ahead of it and never replaces an in-flight write', async() => {
    // risk: data loss — replacing a snapshot that is already writing would silently drop it
    const harness = new CoalescerHarness();
    const first = harness.save(CoalescerHarness.state([{ id: 'm1', text: 'one' }]));
    const second = harness.save(CoalescerHarness.state([{ id: 'm1', text: 'two' }]));
    const third = harness.save(CoalescerHarness.state([{ id: 'm1', text: 'three' }]));
    await Promise.all([first, second, third]);
    expect(harness.written).toEqual([['m1=one'], ['m1=three']]);
  });

  it('does not coalesce across another writer queued after the waiting snapshot', async() => {
    // risk: reordering — a delta/append queued between two snapshots must still run between them
    const harness = new CoalescerHarness();
    const blocker = harness.block();
    const order: string[] = [];
    const s1 = harness.save(CoalescerHarness.state([{ id: 'm1', text: 'a' }])).then(() => order.push('s1'));
    const append = harness.queue.run(['T'], async() => { order.push('append') });
    const s2 = harness.save(CoalescerHarness.state([{ id: 'm1', text: 'b' }])).then(() => order.push('s2'));
    harness.unblock();
    await Promise.all([blocker, s1, append, s2]);
    expect(harness.written).toEqual([['m1=a'], ['m1=b']]);
    expect(order).toEqual(['s1', 'append', 's2']);
  });

  it('keeps both writes when the newer snapshot drops a row the older one had', async() => {
    // risk: message loss — a bounded window missing an older row must not erase that row's write
    const harness = new CoalescerHarness();
    const blocker = harness.block();
    const saves = [
      harness.save(CoalescerHarness.state([{ id: 'old', text: 'kept' }, { id: 'm1', text: 'a' }])),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'b' }])),
    ];
    harness.unblock();
    await Promise.all([blocker, ...saves]);
    expect(harness.written).toEqual([['old=kept', 'm1=a'], ['m1=b']]);
  });

  it.each([
    ['the newer snapshot is tail-only (partialHistory)', {}, { partialHistory: true }],
    ['the older snapshot is tail-only (partialHistory)', { partialHistory: true }, {}],
    ['the newer snapshot carries a settings patch', {}, { settingsPatch: { model: 'x' } }],
  ])('keeps both writes when %s', async(_label, earlierExtra, laterExtra) => {
    // risk: data accuracy — partial views and settings patches are not covered by a later full snapshot
    const harness = new CoalescerHarness();
    const blocker = harness.block();
    const saves = [
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'a' }], earlierExtra as any)),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'b' }], laterExtra as any)),
    ];
    harness.unblock();
    await Promise.all([blocker, ...saves]);
    expect(harness.written).toEqual([['m1=a'], ['m1=b']]);
  });

  it('keeps both writes when the older snapshot carries one-shot cache removals', async() => {
    // risk: data accuracy — an explicit removal would be lost if the snapshot carrying it were replaced
    const harness = new CoalescerHarness();
    const blocker = harness.block();
    const earlier = CoalescerHarness.state([{ id: 'm1', text: 'a' }]);
    (earlier.thread as any).remote = { removedFromCache: ['gone'] };
    const saves = [harness.save(earlier), harness.save(CoalescerHarness.state([{ id: 'm1', text: 'b' }]))];
    harness.unblock();
    await Promise.all([blocker, ...saves]);
    expect(harness.written).toEqual([['m1=a'], ['m1=b']]);
  });

  it('keeps both writes when the remote binding flips between snapshots', async() => {
    // risk: data accuracy — a remote-bound save writes a different row set, so a flip must never coalesce
    for (const [earlierRemote, laterRemote] of [[undefined, { serverThreadId: 'srv' }], [{ serverThreadId: 'srv' }, undefined]]) {
      const harness = new CoalescerHarness();
      const blocker = harness.block();
      const earlier = CoalescerHarness.state([{ id: 'm1', text: 'a' }]);
      const later = CoalescerHarness.state([{ id: 'm1', text: 'b' }]);
      if (earlierRemote) (earlier.thread as any).remote = earlierRemote;
      if (laterRemote) (later.thread as any).remote = laterRemote;
      const saves = [harness.save(earlier), harness.save(later)];
      harness.unblock();
      await Promise.all([blocker, ...saves]);
      expect(harness.written).toEqual([['m1=a'], ['m1=b']]);
    }
  });

  it('keeps both writes when the newer snapshot regresses a reply attempt or disposition', async() => {
    // risk: data accuracy — a stale retry view must not replace a newer final answer
    const reply = (attempt: number, disposition?: string) => ({
      producer: { producerKind: 'assistant_reply', runId: 'run-1', replyId: 'reply-1', attempt, streamId: `stream-${ attempt }`, segment: 0 },
      ...(disposition ? { disposition } : {}),
    });
    for (const [earlierMeta, laterMeta] of [
      [reply(2), reply(1)],
      [reply(1, 'final'), reply(1, 'interim')],
    ]) {
      const harness = new CoalescerHarness();
      const blocker = harness.block();
      const saves = [
        harness.save(CoalescerHarness.state([{ id: 'm1', text: 'a', kind: 'sulla', ...earlierMeta }])),
        harness.save(CoalescerHarness.state([{ id: 'm1', text: 'b', kind: 'sulla', ...laterMeta }])),
      ];
      harness.unblock();
      await Promise.all([blocker, ...saves]);
      expect(harness.written).toHaveLength(2);
    }
    // Control: an advancing attempt (newer covers older) does collapse.
    const harness = new CoalescerHarness();
    const blocker = harness.block();
    const saves = [
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'a', kind: 'sulla', ...reply(1, 'interim') }])),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'b', kind: 'sulla', ...reply(2, 'final') }])),
    ];
    harness.unblock();
    await Promise.all([blocker, ...saves]);
    expect(harness.written).toEqual([['m1=b']]);
  });

  it('coalesces per thread only', async() => {
    // risk: tenant/thread isolation — one chat's snapshot must never replace another chat's
    const harness = new CoalescerHarness();
    const blockT = harness.block('T');
    const blockU = harness.queue.run(['U'], async() => undefined);
    const saves = [
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 't1' }]), 'T'),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 'u1' }]), 'U'),
      harness.save(CoalescerHarness.state([{ id: 'm1', text: 't2' }]), 'T'),
    ];
    harness.unblock();
    await Promise.all([blockT, blockU, ...saves]);
    expect(harness.written).toContainEqual(['m1=t2']);
    expect(harness.written).toContainEqual(['m1=u1']);
    expect(harness.written).not.toContainEqual(['m1=t1']);
  });
});
