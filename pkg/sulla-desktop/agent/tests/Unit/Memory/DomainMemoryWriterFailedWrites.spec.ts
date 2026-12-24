// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real DomainMemoryWriter and DomainMemoryWriteLedger run against a small fake inbox, bookmark store and
// model run (the outside edges). Fixtures are synthetic.
import { beforeEach, describe, expect, it } from 'vitest';

import { DomainMemoryWriter } from '../../../memory/writers/DomainMemoryWriter';
import { DomainMemoryWriteLedger } from '../../../memory/writers/DomainMemoryWriteLedger';
import { DomainWriterMaterialFormatter } from '../../../memory/writers/DomainWriterMaterialFormatter';

import type { WriterMaterialMessage } from '../../../app/Repositories/DomainWriterMaterialRepository';
import type { DomainWriterGraphRunner, WriterBookmarkStore, WriterMaterialSource, WriterTimerPort } from '../../../memory/writers/DomainWriterContracts';

const MAX_FAILED_ATTEMPTS = 5; // MemoryWriterInboxService default
const CONVERSATION = 'conv-1';

/** Inbox with the service's retry/park rule: a thread claimed MAX_FAILED_ATTEMPTS times is out of retries. */
class FakeInbox {
  readonly queued = new Map<string, number>(); // threadId -> attempts so far
  readonly acked: string[] = [];
  private claimed: string[] = [];

  enqueue(threadId: string): void { this.queued.set(threadId, 0) }
  subscribe() { return () => undefined }
  async claimBatch() {
    const threads = [...this.queued.keys()];
    if (!threads.length) return null;
    this.claimed = threads;
    this.handedBack = [];
    const at = new Date(0);
    return {
      batchId: 'batch', domain: 'human', claimedAt: 0, threadIds: threads,
      threads: threads.map(threadId => {
        const attempts = (this.queued.get(threadId) ?? 0) + 1;
        this.queued.set(threadId, attempts);
        return { threadId, notifyCount: 1, attempts, firstNotifiedAt: at, lastNotifiedAt: at };
      }),
    };
  }
  canDefer(thread: { attempts: number }) { return thread.attempts < 2 }
  canRetryFailure(thread: { attempts: number }) { return thread.attempts < MAX_FAILED_ATTEMPTS }
  async releaseThreads(_batchId: string, threadIds: string[]) { this.handedBack = [...threadIds]; return threadIds }
  async returnUncounted(_batchId: string, threadIds: string[]) {
    for (const threadId of threadIds) this.queued.set(threadId, Math.max(0, (this.queued.get(threadId) ?? 1) - 1));
    this.handedBack = [...this.handedBack, ...threadIds];
    return threadIds.length;
  }
  async defer() { return [] }
  async postpone() { return 0 }
  async release() { return 0 }
  async ack() {
    const handedBack = new Set(this.handedBack);
    for (const threadId of this.claimed) {
      if (handedBack.has(threadId)) continue;
      this.queued.delete(threadId);
      this.acked.push(threadId);
    }
    return { completed: this.claimed.length, requeued: 0 };
  }
  handedBack: string[] = [];
}

class OneThreadMaterial implements WriterMaterialSource {
  readonly messages: WriterMaterialMessage[] = [
    { seq: '1', role: 'user', kind: null, content: 'Remember that I prefer short replies.', toolName: null, source: null },
    { seq: '2', role: 'assistant', kind: null, content: 'Noted.', toolName: null, source: null },
  ];
  async conversationsForThread() { return [{ conversationId: CONVERSATION, agentId: 'synthetic-agent' }] }
  async messagesAfter(_conversationId: string, afterSeq: string, limit: number) {
    return this.messages.filter(message => BigInt(message.seq) > BigInt(afterSeq)).slice(0, limit);
  }
}

class Bookmarks implements WriterBookmarkStore {
  value = '0';
  advances = 0;
  async lastReviewedSeq() { return this.value }
  async advance(request: { expectedSeq: string; toSeq: string }) {
    if (this.value !== request.expectedSeq) return { advanced: false, lastReviewedSeq: this.value };
    this.value = request.toSeq;
    this.advances++;
    return { advanced: true, lastReviewedSeq: this.value };
  }
}

class ManualTimers implements WriterTimerPort {
  readonly pending: (() => void)[] = [];
  set(callback: () => void): unknown { this.pending.push(callback); return this.pending.length }
  clear(): void { /* not needed */ }
}

describe('DomainMemoryWriter with refused domain writes', () => {
  let inbox: FakeInbox;
  let material: OneThreadMaterial;
  let bookmarks: Bookmarks;
  let ledger: DomainMemoryWriteLedger;
  let clock: number;
  let warnings: string[];
  let behaviour: Array<'refuse' | 'save' | 'refuse_then_save'>;
  let runs: number;
  let writer: DomainMemoryWriter;

  const graph: DomainWriterGraphRunner = {
    async run() {
      runs++;
      const mode = behaviour.shift() ?? 'save';
      // The model's tool calls reach the app as separate requests; the app records each attempt in the ledger.
      if (mode === 'refuse' || mode === 'refuse_then_save') {
        ledger.record({ action: 'add domain memory', domain: 'human', conversationId: CONVERSATION, ok: false, code: 'revision_conflict' });
      }
      if (mode === 'save' || mode === 'refuse_then_save') {
        ledger.record({ action: 'add domain memory', domain: 'human', conversationId: CONVERSATION, ok: true, code: null });
      }
      return { completed: true, providerCompacted: false };
    },
  };

  beforeEach(() => {
    inbox = new FakeInbox();
    inbox.enqueue('thread-1');
    material = new OneThreadMaterial();
    bookmarks = new Bookmarks();
    ledger = new DomainMemoryWriteLedger();
    clock = 1_000;
    warnings = [];
    behaviour = [];
    runs = 0;
    const logger = { info: () => undefined, warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) } };
    const session = { threadId: 'memory-writer:human:1', resets: 0, afterRun: async() => undefined };
    writer = new DomainMemoryWriter('human', session as never, 'prompt', [], inbox as never, material, bookmarks, graph,
      new DomainWriterMaterialFormatter(), new ManualTimers(), { backoffMs: 10, maxBackoffMs: 10 }, logger, () => clock,
      { isEnabled: async() => true }, ledger);
    writer.start();
  });

  const drain = async() => {
    clock += 1_000; // past any backoff
    writer.wake();
    await writer.idle();
  };

  // Story: A domain write the app refused is never treated as saved: it is logged, the range is not bookmarked or acked, and it is retried
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md (errors never swallowed)
  // Catches: the writer advancing its bookmark past material whose memory write was refused, losing it forever
  it('logs a refused write, keeps the range unbookmarked and the thread queued, then saves it on retry', async() => {
    behaviour = ['refuse', 'save'];
    await drain();

    expect(runs).toBe(1);
    expect(bookmarks.value).toBe('0');
    expect(inbox.acked).toEqual([]);
    expect(inbox.queued.has('thread-1')).toBe(true);
    expect(warnings.some(line => line.includes('range_write_failed') && line.includes('revision_conflict'))).toBe(true);
    expect(writer.stats()).toMatchObject({ failedWrites: 1, failures: 1 });

    await drain();
    expect(runs).toBe(2);
    expect(bookmarks.value).toBe('2');
    expect(inbox.acked).toEqual(['thread-1']);
  });

  // Story: A refused write that the model later retried successfully does not block the range
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: one transient refusal (then a good save) keeping a range stuck unbookmarked
  it('bookmarks the range when the last write of the run succeeded after an earlier refusal', async() => {
    behaviour = ['refuse_then_save'];
    await drain();

    expect(bookmarks.value).toBe('2');
    expect(inbox.acked).toEqual(['thread-1']);
    expect(writer.stats().failedWrites).toBe(0);
  });

  // Story: A thread whose writes keep being refused is retried with growing backoff and parked after 5 failures
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: a poison thread retried forever (stalling the domain) or parked too early, or never bookmarked-and-logged
  it('retries with backoff and parks the thread after 5 failed attempts, without ever bookmarking it', async() => {
    behaviour = Array.from({ length: 10 }, () => 'refuse' as const);
    for (let attempt = 1; attempt <= 4; attempt++) {
      await drain();
      expect(inbox.queued.get('thread-1')).toBe(attempt); // still queued
    }
    expect(inbox.acked).toEqual([]);

    await drain(); // 5th claim: out of retries
    expect(runs).toBe(5);
    expect(inbox.acked).toEqual(['thread-1']);
    expect(writer.stats().parked).toBe(1);
    expect(bookmarks.value).toBe('0'); // parked, never marked as reviewed
    expect(bookmarks.advances).toBe(0);
    // #4105 logs structured writer events; parking is the thread_parked event.
    expect(warnings.some(line => line.includes('thread_parked') && line.includes('thread-1'))).toBe(true);
  });

  // Story: the writer waits before retrying a failed batch (backoff), not hammering the model
  // Asked: 2026-12-15 · Source: Product Owner chat, ACCEPTANCE-multi-domain-memory.md
  // Catches: an immediate retry loop after a failure
  it('does not run again before the backoff has passed', async() => {
    behaviour = ['refuse', 'save'];
    clock += 1_000;
    writer.wake();
    await writer.idle();
    expect(runs).toBe(1);

    writer.wake(); // same instant: backoff (10ms) has not passed
    await writer.idle();
    expect(runs).toBe(1);
  });
});
