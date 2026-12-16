// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real MemoryWriterInboxRepository, MemoryWriterInboxService, wake hub and DomainMemoryWriter run on a
// disposable in-process Postgres (PGlite) holding the real memory_writer_inbox table (migrations 0194 + 0199).
// Only the model run, material source and bookmark store are fakes. Fixtures are synthetic.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MemoryWriterInboxRepository } from '../../../app/Repositories/MemoryWriterInboxRepository';
import { up as up0194 } from '../../../database/migrations/0194_create_memory_writer_inbox';
import { up as up0199 } from '../../../database/migrations/0199_memory_writer_inbox_postpone_count';
import { MemoryWriterInboxService } from '../../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../../memory/writerInbox/MemoryWriterInboxWakeHub';
import { DomainMemoryWriteLedger } from '../../../memory/writers/DomainMemoryWriteLedger';
import { DomainMemoryWriter } from '../../../memory/writers/DomainMemoryWriter';
import { DomainWriterMaterialFormatter } from '../../../memory/writers/DomainWriterMaterialFormatter';
import { DomainWriterSession } from '../../../memory/writers/DomainWriterSession';

import type { WriterConversationRef, WriterMaterialMessage } from '../../../app/Repositories/DomainWriterMaterialRepository';
import type { MemoryDomain } from '../../../memory/writerInbox/MemoryDomainCatalog';
import type {
  DomainWriterGraphRunner, DomainWriterRunRequest, DomainWriterRunResult, WriterBookmarkStore, WriterMaterialSource, WriterTimerPort,
} from '../../../memory/writers/DomainWriterContracts';

const DOMAIN: MemoryDomain = 'human';
const silent = { info: () => undefined, warn: () => undefined };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Timers that never fire on their own: wakes and retries are driven by the test. */
class InertTimers implements WriterTimerPort {
  set(): unknown { return {} }
  clear(): void {}
}

class SyntheticMaterial implements WriterMaterialSource {
  readonly conversations = new Map<string, WriterConversationRef[]>();
  readonly messages = new Map<string, WriterMaterialMessage[]>();

  addTurn(threadId: string, text: string): void {
    const conversationId = `conv-${ threadId }`;
    this.conversations.set(threadId, [{ conversationId, agentId: 'synthetic-agent' }]);
    const list = this.messages.get(conversationId) ?? [];
    list.push({ seq: String(list.length + 1), role: 'user', kind: null, content: text, toolName: null, source: null });
    this.messages.set(conversationId, list);
  }

  async conversationsForThread(threadId: string) { return this.conversations.get(threadId) ?? [] }
  async messagesAfter(conversationId: string, afterSeq: string, limit: number) {
    return (this.messages.get(conversationId) ?? []).filter(m => BigInt(m.seq) > BigInt(afterSeq)).slice(0, limit);
  }
}

class SyntheticBookmarks implements WriterBookmarkStore {
  readonly values = new Map<string, string>();
  async lastReviewedSeq(domain: MemoryDomain, conversationId: string) { return this.values.get(`${ domain }|${ conversationId }`) ?? '0' }
  async advance(request: { domain: MemoryDomain; conversationId: string; expectedSeq: string; toSeq: string }) {
    const key = `${ request.domain }|${ request.conversationId }`;
    if ((this.values.get(key) ?? '0') !== request.expectedSeq) return { advanced: false, lastReviewedSeq: this.values.get(key) ?? '0' };
    this.values.set(key, request.toSeq);
    return { advanced: true, lastReviewedSeq: request.toSeq };
  }
}

/** Model boundary: fails the next `failNext` runs with a provider-style error, then completes. */
class FlakyGraph implements DomainWriterGraphRunner {
  readonly requests: DomainWriterRunRequest[] = [];
  failNext = 0;

  async run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    this.requests.push(request);
    if (this.failNext > 0) {
      this.failNext--;
      const error = new Error('synthetic transient provider error');
      error.name = 'SyntheticProviderError';
      throw error;
    }
    return { completed: true, providerCompacted: false };
  }
}

describe('memory writer inbox retry budget', { timeout: 60_000 }, () => {
  let db: PGlite;
  let repository: MemoryWriterInboxRepository;

  beforeAll(async() => {
    db = new PGlite();
    await db.exec(up0194);
    await db.exec(up0199);
    repository = new MemoryWriterInboxRepository({ query: async(sql: string, params?: unknown[]) => (await db.query(sql, params as any[])).rows } as any);
  }, 120_000);

  afterAll(async() => {
    await db.close();
  });

  beforeEach(async() => {
    await db.exec('TRUNCATE memory_writer_inbox');
  });

  async function row(threadId: string) {
    const rows = (await db.query<any>(`SELECT attempts, postpone_count, claimed_batch_id, not_before, not_before > now() AS delayed
      FROM memory_writer_inbox WHERE domain = $1 AND thread_id = $2`, [DOMAIN, threadId])).rows;
    return rows[0] ?? null;
  }

  function harness() {
    let batch = 0;
    let clock = 1_000_000;
    const inbox = new MemoryWriterInboxService(repository, new MemoryWriterInboxWakeHub(new InertTimers(), Date.now, silent),
      { settleMs: 0, maxAttempts: 2, maxFailedAttempts: 5 }, silent, { every: () => null, cancel: () => undefined }, 'owner-spec', () => `batch-${ ++batch }`);
    const material = new SyntheticMaterial();
    const graph = new FlakyGraph();
    const session = new DomainWriterSession(DOMAIN, 1, { lastPromptTokens: async() => 1_000 }, { drop: async() => undefined },
      { contextWindowTokens: 100_000, resetRatio: 0.75 }, () => clock, silent);
    const writer = new DomainMemoryWriter(DOMAIN, session, 'synthetic prompt', ['exec'], inbox, material, new SyntheticBookmarks(), graph,
      new DomainWriterMaterialFormatter(), new InertTimers(),
      // The no-material delay is long enough that one drain pass never re-claims the row it just postponed.
      { noMaterialBackoffMs: 50, noMaterialMaxBackoffMs: 50, noMaterialMaxPostpones: 1_000, backoffMs: 1, maxBackoffMs: 1 }, silent, () => clock,
      { isEnabled: async() => true }, new DomainMemoryWriteLedger());
    writer.start();

    /** One drain pass after any postpone/backoff window has passed (DB clock and writer clock). */
    const pass = async() => {
      await pause(80);
      clock += 1_000;
      writer.wake();
      await writer.idle();
    };

    return { inbox, material, graph, writer, pass };
  }

  // risk: data accuracy — a turn's memory silently deleted unreviewed
  // Story: A job thread whose transcript is not readable yet keeps waiting, and when its material finally arrives one
  //        flaky provider call must not cost it its memory
  // Catches: postpones eating the failure budget, so the first transient failure on real material parks the thread
  //          and ack() deletes it unreviewed (old code: attempts was 11 at the failure, over maxFailedAttempts 5)
  it('retries a thread postponed 10+ times for no material when it then hits one transient failure', async() => {
    const h = harness();
    await h.inbox.notify('job-thread-late');

    // A slow in-process database can let one drain re-claim the row after its short delay, so count postpones, not passes.
    while (h.writer.stats().awaitingMaterial < 10) await h.pass();
    const waiting = await row('job-thread-late');
    expect(waiting.postpone_count).toBeGreaterThanOrEqual(10);
    expect(waiting.postpone_count).toBe(h.writer.stats().awaitingMaterial);
    expect(waiting.attempts).toBe(0); // postpones are not failures

    h.material.addTurn('job-thread-late', 'synthetic: the user prefers weekly summaries');
    h.graph.failNext = 1;
    await h.pass();

    const afterFailure = await row('job-thread-late');
    expect(afterFailure).not.toBeNull(); // handed back, not acked
    expect(afterFailure.claimed_batch_id).toBeNull();
    expect(afterFailure.attempts).toBe(1);
    expect(h.writer.stats().parked).toBe(0);

    await h.pass();
    expect(await row('job-thread-late')).toBeNull(); // reviewed, then completed
    expect(h.graph.requests).toHaveLength(2);
    expect(h.writer.stats().parked).toBe(0);
  });

  // risk: availability — one poison thread stalling a domain forever
  // Story: A thread whose review always fails is still parked once it has used its budget, so the domain keeps draining
  // Catches: the postpone fix making real failures retry forever
  it('still parks a thread whose real reviews keep failing once the budget is used', async() => {
    const h = harness();
    h.material.addTurn('poison-thread', 'synthetic: anything');
    h.graph.failNext = 100;
    await h.inbox.notify('poison-thread');

    for (let i = 0; i < 4; i++) await h.pass();
    const retrying = await row('poison-thread');
    expect(retrying.attempts).toBe(4);
    expect(h.writer.stats().parked).toBe(0);

    await h.pass(); // 5th failed claim: out of budget
    expect(await row('poison-thread')).toBeNull();
    expect(h.writer.stats().parked).toBe(1);
    expect(h.graph.requests).toHaveLength(5);
  });

  // risk: data accuracy — a new turn delayed for hours behind an old postpone
  // Story: A thread re-notified while its batch was being reviewed is requeued right away, never pushed back
  // Catches: postpone() delaying a bumped row, so the new turn waits out the no-material backoff
  it('never delays a row re-notified mid-batch; ack requeues it for an immediate claim', async() => {
    const h = harness();
    await h.inbox.notify('bumped-thread');
    await h.inbox.notify('quiet-thread');
    const batch = await h.inbox.claimBatch(DOMAIN);
    expect(batch?.threadIds.sort()).toEqual(['bumped-thread', 'quiet-thread']);

    await h.inbox.notify('bumped-thread'); // a new turn lands mid-batch
    const postponed = await h.inbox.postpone(batch!.batchId, ['bumped-thread', 'quiet-thread'], 60 * 60_000);
    expect(postponed).toBe(1); // only the quiet row

    const quiet = await row('quiet-thread');
    expect(quiet.claimed_batch_id).toBeNull();
    expect(quiet.delayed).toBe(true);
    expect(quiet.postpone_count).toBe(1);

    const bumped = await row('bumped-thread');
    expect(bumped.claimed_batch_id).toBe(batch!.batchId); // left for ack
    expect(bumped.not_before).toBeNull();

    const acked = await h.inbox.ack(batch!.batchId);
    expect(acked).toEqual({ completed: 0, requeued: 1 });
    const requeued = await row('bumped-thread');
    expect(requeued.not_before).toBeNull();
    expect(requeued.postpone_count).toBe(0);

    const next = await h.inbox.claimBatch(DOMAIN);
    expect(next?.threadIds).toEqual(['bumped-thread']); // eligible now; the quiet row is still postponed
  });
});
