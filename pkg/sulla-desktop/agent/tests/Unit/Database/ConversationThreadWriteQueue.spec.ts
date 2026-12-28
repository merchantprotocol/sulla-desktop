// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S1, live acceptance 2026-12-23): with agents running, same-process writers of one
// chat thread must wait in Node, one at a time and in arrival order, instead of each holding a
// pooled Postgres connection blocked on pg_advisory_xact_lock.
import { describe, expect, it } from 'vitest';

import { ConversationThreadWriteQueue } from '../../../database/models/ConversationThreadWriteQueue';

/** A write task whose completion the test controls, recording when it started. */
class ControlledWrite {
  started = false;
  private resolveFn!: (value: string) => void;
  private rejectFn!: (error: Error) => void;
  private readonly done = new Promise<string>((resolve, reject) => { this.resolveFn = resolve; this.rejectFn = reject });

  constructor(private readonly log: string[], readonly name: string) {}

  readonly task = (): Promise<string> => {
    this.started = true;
    this.log.push(`start:${ this.name }`);
    return this.done;
  };

  finish(): void { this.log.push(`end:${ this.name }`); this.resolveFn(this.name) }
  fail(): void { this.log.push(`fail:${ this.name }`); this.rejectFn(new Error(`${ this.name } failed`)) }
}

class QueueHarness {
  readonly queue = new ConversationThreadWriteQueue();
  readonly log: string[] = [];

  write(name: string): ControlledWrite { return new ControlledWrite(this.log, name) }

  /** Let every already-resolved continuation run. */
  async settle(): Promise<void> { for (let i = 0; i < 10; i++) await Promise.resolve() }
}

describe('ConversationThreadWriteQueue (A14 S1 per-thread FIFO)', () => {
  it('runs same-thread writers one at a time in arrival order', async() => {
    // risk: data accuracy — overlapping writers of one thread stack on the advisory lock and can land out of order
    const harness = new QueueHarness();
    const [a, b, c] = ['a', 'b', 'c'].map(name => harness.write(name));
    const results = [a, b, c].map(write => harness.queue.run(['thread-1'], write.task));
    await harness.settle();
    expect([a.started, b.started, c.started]).toEqual([true, false, false]);
    a.finish(); await harness.settle();
    expect([b.started, c.started]).toEqual([true, false]);
    b.finish(); await harness.settle();
    c.finish();
    expect(await Promise.all(results)).toEqual(['a', 'b', 'c']);
    expect(harness.log).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  it('runs writers of different threads concurrently', async() => {
    // risk: one slow thread must not stall every other chat's saves
    const harness = new QueueHarness();
    const one = harness.write('one');
    const two = harness.write('two');
    void harness.queue.run(['thread-1'], one.task);
    void harness.queue.run(['thread-2'], two.task);
    await harness.settle();
    expect([one.started, two.started]).toEqual([true, true]);
    one.finish(); two.finish();
  });

  it('a failed write neither blocks nor fails the writers queued behind it', async() => {
    // risk: data loss — one failed save must not drop the next message write
    const harness = new QueueHarness();
    const bad = harness.write('bad');
    const good = harness.write('good');
    const failed = harness.queue.run(['thread-1'], bad.task);
    const next = harness.queue.run(['thread-1'], good.task);
    bad.fail();
    await expect(failed).rejects.toThrow('bad failed');
    await harness.settle();
    expect(good.started).toBe(true);
    good.finish();
    await expect(next).resolves.toBe('good');
  });

  it('a multi-key writer waits for every key and later writers of either key wait for it (no deadlock)', async() => {
    // risk: appendMessages names several linked headers; it must serialise against each without deadlocking
    const harness = new QueueHarness();
    const onA = harness.write('onA');
    const onB = harness.write('onB');
    const both = harness.write('both');
    const afterA = harness.write('afterA');
    void harness.queue.run(['A'], onA.task);
    void harness.queue.run(['B'], onB.task);
    const bothResult = harness.queue.run(['A', 'B', 'A', ''], both.task);
    const afterResult = harness.queue.run(['A'], afterA.task);
    await harness.settle();
    expect(both.started).toBe(false);
    onA.finish(); await harness.settle();
    expect(both.started).toBe(false);
    onB.finish(); await harness.settle();
    expect(both.started).toBe(true);
    expect(afterA.started).toBe(false);
    both.finish(); await harness.settle();
    expect(afterA.started).toBe(true);
    afterA.finish();
    await expect(Promise.all([bothResult, afterResult])).resolves.toEqual(['both', 'afterA']);
  });

  it('reports pending/latest writes and forgets a key once idle', async() => {
    // risk: findSelectedAgent waits on pending(); a leaked tail would make it wait forever or never
    const harness = new QueueHarness();
    expect(harness.queue.pending('thread-1')).toBeUndefined();
    const first = harness.write('first');
    const second = harness.write('second');
    const p1 = harness.queue.run(['thread-1'], first.task);
    expect(harness.queue.isLatest('thread-1', p1)).toBe(true);
    const p2 = harness.queue.run(['thread-1'], second.task);
    expect(harness.queue.isLatest('thread-1', p1)).toBe(false);
    expect(harness.queue.pending('thread-1')).toBe(p2);
    first.finish(); second.finish();
    await Promise.all([p1, p2]);
    await harness.settle();
    expect(harness.queue.pending('thread-1')).toBeUndefined();
  });
});
