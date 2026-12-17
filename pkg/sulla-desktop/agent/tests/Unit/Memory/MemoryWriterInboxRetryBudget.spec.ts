// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real MemoryWriterInboxRepository, MemoryWriterInboxService, wake hub and DomainMemoryWriter run on a
// disposable in-process Postgres (PGlite) holding the real memory_writer_inbox table (migrations 0194 + 0199).
// Only the model run, material source and bookmark store are fakes. Fixtures are synthetic.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { VaultBrokerError } from '../../../../vault-broker/VaultBrokerError';
import { MemoryWriterInboxRepository } from '../../../app/Repositories/MemoryWriterInboxRepository';
import { up as up0194 } from '../../../database/migrations/0194_create_memory_writer_inbox';
import { up as up0199 } from '../../../database/migrations/0199_memory_writer_inbox_postpone_count';
import {
  AuthExpired,
  CliExhausted,
  QuotaExceeded,
  RateLimited,
  TimedOut,
  Transient,
  VaultUnreachable,
} from '../../../languagemodels/failures';
import { InfrastructureFailure } from '../../../languagemodels/providerRecovery';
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

/** Model boundary: fails the next `failNext` runs with a configured error, then completes. */
class FlakyGraph implements DomainWriterGraphRunner {
  readonly requests: DomainWriterRunRequest[] = [];
  failNext = 0;
  /** Fails every run whose message contains this text (a thread that can never be reviewed). */
  failWhenMessageHas: string | null = null;
  /** Optional factory for the thrown error when failing; defaults to a plain thread-scoped error. */
  errorFactory: ((attemptIndex: number) => Error) | null = null;
  private failureIndex = 0;

  async run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    this.requests.push(request);
    if (this.failWhenMessageHas && request.userMessage.includes(this.failWhenMessageHas)) {
      if (this.errorFactory) throw this.errorFactory(this.failureIndex++);
      const error = new Error('synthetic permanent provider error');
      error.name = 'SyntheticProviderError';
      throw error;
    }
    if (this.failNext > 0) {
      this.failNext--;
      if (this.errorFactory) throw this.errorFactory(this.failureIndex++);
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
    const rows = (await db.query<any>(`SELECT attempts, postpone_count, claimed_batch_id, not_before, not_before > now() AS delayed,
        EXTRACT(EPOCH FROM (not_before - now())) AS delay_seconds
      FROM memory_writer_inbox WHERE domain = $1 AND thread_id = $2`, [DOMAIN, threadId])).rows;
    return rows[0] ?? null;
  }

  function harness(backoff: { backoffMs: number; maxBackoffMs: number } = { backoffMs: 1, maxBackoffMs: 1 }) {
    let batch = 0;
    let clock = 1_000_000;
    const inbox = new MemoryWriterInboxService(repository, new MemoryWriterInboxWakeHub(new InertTimers(), Date.now, silent),
      { settleMs: 0, maxAttempts: 2, maxFailedAttempts: 5 }, silent, { every: () => null, cancel: () => undefined }, 'owner-spec', () => `batch-${ ++batch }`);
    const material = new SyntheticMaterial();
    const graph = new FlakyGraph();
    const bookmarks = new SyntheticBookmarks();
    const session = new DomainWriterSession(DOMAIN, 1, { lastPromptTokens: async() => 1_000 }, { drop: async() => undefined },
      { contextWindowTokens: 100_000, resetRatio: 0.75 }, () => clock, silent);
    const writer = new DomainMemoryWriter(DOMAIN, session, 'synthetic prompt', ['exec'], inbox, material, bookmarks, graph,
      new DomainWriterMaterialFormatter(), new InertTimers(),
      // The no-material delay is long enough that one drain pass never re-claims the row it just postponed.
      { noMaterialBackoffMs: 50, noMaterialMaxBackoffMs: 50, noMaterialMaxPostpones: 1_000, ...backoff }, silent, () => clock,
      { isEnabled: async() => true }, new DomainMemoryWriteLedger());
    writer.start();

    /** One drain pass after any postpone/backoff window has passed (DB clock and writer clock). */
    const pass = async() => {
      await pause(80);
      clock += 1_000;
      writer.wake();
      await writer.idle();
    };

    return { inbox, material, graph, writer, pass, bookmarks };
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

  // risk: availability / data accuracy — a dead model launching one CLI per queued thread, and threads marked done unreviewed
  // Story: A writer whose first model run fails stops the batch: one run launched, the failed thread handed back,
  //        every other thread returned unreviewed after the backoff, nothing acked or bookmarked
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 ("must back off, not re-launch 8 CLIs, must not mark work done")
  // Catches: the loop reviewing every thread after a failure (N doomed CLI launches), or acking the rest as reviewed
  it('launches one model run when the first thread fails and returns the rest unreviewed with the backoff', async() => {
    const h = harness({ backoffMs: 60_000, maxBackoffMs: 600_000 });
    const ids = ['t-1', 't-2', 't-3', 't-4'];
    for (const id of ids) {
      h.material.addTurn(id, `synthetic: turn for ${ id }`);
      await h.inbox.notify(id);
    }
    h.graph.failNext = 100;
    await h.pass();

    expect(h.graph.requests).toHaveLength(1);
    const rows = await Promise.all(ids.map(row));
    expect(rows.every(r => r !== null)).toBe(true); // none acked as reviewed
    expect(rows.every(r => r.claimed_batch_id === null)).toBe(true);
    const handedBack = rows.filter(r => r.attempts === 1);
    const returned = rows.filter(r => r.attempts === 0);
    expect(handedBack).toHaveLength(1); // the failed thread keeps its used attempt
    expect(returned).toHaveLength(3);
    for (const r of returned) {
      expect(r.postpone_count).toBe(0);
      expect(r.delayed).toBe(true);
      expect(Number(r.delay_seconds)).toBeGreaterThan(50); // the 60s first backoff step
    }
    expect(h.bookmarks.values.size).toBe(0);
  });

  // risk: data accuracy — a poison thread retried forever, or parked too early
  // Story: A thread whose model run keeps failing uses an attempt on every failure, even while the writer is already failing, and is parked after its budget
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 (existing "parks after 5" behavior must survive)
  // Catches: the failed thread being returned uncounted so it is never parked
  it('counts every failure of the failed thread and parks it once the budget is used', async() => {
    const h = harness();
    h.material.addTurn('victim-thread', 'synthetic: anything');
    h.graph.failNext = 100;
    await h.inbox.notify('victim-thread');

    await h.pass();
    expect((await row('victim-thread')).attempts).toBe(1);
    await h.pass();
    expect((await row('victim-thread')).attempts).toBe(2); // second failure, writer already failing: still counted

    for (let i = 0; i < 8; i++) await h.pass();
    expect(await row('victim-thread')).toBeNull(); // parked after its attempts
    expect(h.writer.stats().parked).toBe(1);
    expect(h.bookmarks.values.size).toBe(0);
  });

  // risk: availability — one poison thread stalling a domain forever
  // Story: A thread that can never be reviewed does not starve the newer threads behind it, and is still parked once its budget is used
  // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 (existing parking behavior must survive)
  // Catches: the oldest poison thread being retried forever, so newer healthy threads never run
  it('still reviews healthy threads and parks the poison thread when a poison thread is the oldest', async() => {
    const h = harness();
    h.material.addTurn('poison-first', 'synthetic: POISON-MARKER');
    h.material.addTurn('healthy-second', 'synthetic: healthy turn');
    h.graph.failWhenMessageHas = 'POISON-MARKER';
    await h.inbox.notify('poison-first');
    await pause(5);
    await h.inbox.notify('healthy-second');

    for (let i = 0; i < 8; i++) await h.pass();
    expect(h.graph.requests.some(r => r.userMessage.includes('healthy turn'))).toBe(true);
    expect(await row('healthy-second')).toBeNull(); // reviewed and completed
    expect(await row('poison-first')).toBeNull(); // parked
    expect(h.writer.stats().parked).toBe(1);
  });

  // risk: data accuracy — an extended provider/CLI outage parking a healthy single-thread inbox unreviewed
  // Story: A single-thread inbox hitting repeated provider/CLI outages (>5 batches) returns the thread uncounted with
  //        growing backoff every time, never calls releaseThreads or parks it, never advances the bookmark, and reviews it once healthy
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8)
  // Catches: outage failures calling releaseThreads and parking a single queued thread after maxFailedAttempts (5)
  it('returns a single thread uncounted with backoff across >5 outage batches without parking or bookmarking it', async() => {
    const h = harness({ backoffMs: 10, maxBackoffMs: 40 });
    const returnUncountedSpy = vi.spyOn(h.inbox, 'returnUncounted');
    const releaseThreadsSpy = vi.spyOn(h.inbox, 'releaseThreads');
    const outageErrors = [
      () => new RateLimited('claude-code'),
      () => new Transient('claude-code'),
      () => new InfrastructureFailure('synthetic spawn failure'),
      () => new CliExhausted('claude-code'),
      () => new VaultUnreachable(),
      () => new QuotaExceeded('claude-code'),
      () => new AuthExpired('claude-code'),
      () => new VaultBrokerError('vault_locked', 'Vault is locked', 423),
      () => Object.assign(new Error('Provider bridge lifecycle revoked'), { code: 'SULLA_INFRA', providerBridgeRevoked: true }),
      () => new Error('HTTP 503: Service Unavailable'),
      () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) }),
    ];
    h.material.addTurn('outage-only-thread', 'synthetic: preserve across outage');
    h.graph.failNext = outageErrors.length;
    h.graph.errorFactory = index => outageErrors[index % outageErrors.length]();
    await h.inbox.notify('outage-only-thread');

    for (let i = 0; i < outageErrors.length; i++) {
      await h.pass();
      if (i === 0) {
        // Immediate wake before the writer backoff window elapses must not launch another run.
        h.writer.wake();
        await h.writer.idle();
        expect(h.graph.requests).toHaveLength(1);
      }
      const queued = await row('outage-only-thread');
      expect(queued).not.toBeNull();
      expect(queued.claimed_batch_id).toBeNull();
      expect(queued.attempts).toBe(0);
      expect(queued.postpone_count).toBe(0);
      expect(h.writer.stats().parked).toBe(0);
      expect(h.bookmarks.values.size).toBe(0);
    }

    expect(releaseThreadsSpy).not.toHaveBeenCalled();
    expect(returnUncountedSpy).toHaveBeenCalledTimes(outageErrors.length);
    expect(returnUncountedSpy.mock.calls.map(([, threadIds, delayMs]) => [threadIds, delayMs])).toEqual(
      outageErrors.map((_, index) => [['outage-only-thread'], Math.min(40, 10 * 2 ** index)]),
    );

    // Once the outage clears, the thread is reviewed, bookmarked, and acked.
    await h.pass();
    expect(await row('outage-only-thread')).toBeNull();
    expect(h.bookmarks.values.get(`${ DOMAIN }|conv-outage-only-thread`)).toBe('1');
    expect(h.writer.stats().parked).toBe(0);
    expect(h.graph.requests).toHaveLength(outageErrors.length + 1);
  });

  // risk: availability / data accuracy — poison threads starving healthy threads or unreached threads burning attempts
  // Story: Thread-scoped failures still consume attempts via releaseThreads and park after 5 attempts while unreached
  //        subsequent threads in the same batch return via returnUncounted without losing attempts
  // Asked: 2026-12-16 · Source: Jonathon, FEATURE-memory-writers-unblock.md / PR #4043 (AC-8)
  // Catches: outage classification stopping poison-thread parking, or unreached sibling threads burning attempts
  it('consumes attempts via releaseThreads for thread-scoped failures while returning unreached threads uncounted', async() => {
    const h = harness({ backoffMs: 10, maxBackoffMs: 40 });
    const returnUncountedSpy = vi.spyOn(h.inbox, 'returnUncounted');
    const releaseThreadsSpy = vi.spyOn(h.inbox, 'releaseThreads');
    h.material.addTurn('poison-scoped', 'synthetic: POISON-SCOPED');
    h.material.addTurn('unreached-sibling', 'synthetic: healthy sibling turn');
    h.graph.failWhenMessageHas = 'POISON-SCOPED';
    h.graph.errorFactory = () => new TimedOut('claude-code');
    await h.inbox.notify('poison-scoped');
    await pause(5);
    await h.inbox.notify('unreached-sibling');

    for (let attempt = 1; attempt <= 4; attempt++) {
      await h.pass();
      expect((await row('poison-scoped')).attempts).toBe(attempt);
      expect((await row('unreached-sibling')).attempts).toBe(0);
      expect(h.writer.stats().parked).toBe(0);
      expect(h.bookmarks.values.size).toBe(0);
    }
    expect(releaseThreadsSpy).toHaveBeenCalledTimes(4);
    expect(releaseThreadsSpy.mock.calls.every(([, ids]) => ids.length === 1 && ids[0] === 'poison-scoped')).toBe(true);
    expect(returnUncountedSpy).toHaveBeenCalledTimes(4);
    expect(returnUncountedSpy.mock.calls.every(([, ids]) => ids.length === 1 && ids[0] === 'unreached-sibling')).toBe(true);

    // 5th failure: poison thread is out of attempts and parked; unreached sibling still returns uncounted.
    await h.pass();
    expect(await row('poison-scoped')).toBeNull();
    expect(h.writer.stats().parked).toBe(1);
    expect(releaseThreadsSpy).toHaveBeenCalledTimes(4);
    expect(returnUncountedSpy).toHaveBeenCalledTimes(5);
    expect((await row('unreached-sibling')).attempts).toBe(0);
    expect(h.bookmarks.values.has(`${ DOMAIN }|conv-poison-scoped`)).toBe(false);

    // Next pass reviews and bookmarks the unreached sibling cleanly.
    await h.pass();
    expect(await row('unreached-sibling')).toBeNull();
    expect(h.bookmarks.values.get(`${ DOMAIN }|conv-unreached-sibling`)).toBe('1');
  });

  describe('returnUncounted', () => {
    async function claim(threadId: string) {
      await repository.notify(threadId, [DOMAIN]);
      const claimed = await repository.claimBatch(DOMAIN, `b-${ threadId }`, 'owner-spec', 0);
      expect(claimed.map(c => c.threadId)).toContain(threadId);

      return `b-${ threadId }`;
    }

    // risk: data accuracy — outage failures eating a thread's retry budget
    // Story: A thread returned during an outage gets its claim's attempt back, keeps its postpone count, and waits out the delay
    // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043
    // Catches: attempts left incremented, postpone_count reset or bumped, or no delay applied
    it('gives the attempt back, leaves postpone_count alone and delays the row', async() => {
      await db.query(`INSERT INTO memory_writer_inbox (domain, thread_id, postpone_count) VALUES ($1, 'p-thread', 3)`, [DOMAIN]);
      const claimed = await repository.claimBatch(DOMAIN, 'b-p', 'owner-spec', 0);
      expect(claimed.map(c => c.threadId)).toEqual(['p-thread']);
      expect((await row('p-thread')).attempts).toBe(1);

      expect(await repository.returnUncounted('b-p', ['p-thread'], 60_000)).toBe(1);
      const after = await row('p-thread');
      expect(after.attempts).toBe(0);
      expect(after.postpone_count).toBe(3);
      expect(after.claimed_batch_id).toBeNull();
      expect(after.delayed).toBe(true);
    });

    // Story: Returning a thread can never push its attempts below zero
    // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043
    // Catches: a negative attempts value breaking the retry-budget math
    it('never takes attempts below zero', async() => {
      const batchId = await claim('floor-thread');
      await db.query(`UPDATE memory_writer_inbox SET attempts = 0 WHERE thread_id = 'floor-thread'`);
      await repository.returnUncounted(batchId, ['floor-thread'], 1_000);
      expect((await row('floor-thread')).attempts).toBe(0);
    });

    // Story: A thread that got a new turn while claimed is not delayed or released, so the new turn is reviewed promptly
    // Asked: 2026-12-16 · Source: Jonathon via coding-manager brief for PR #4043 (generation guard)
    // Catches: returnUncounted delaying a re-notified row, or releasing it so ack() cannot requeue it
    it('leaves a row re-notified mid-batch claimed and undelayed', async() => {
      const batchId = await claim('bumped-return');
      await repository.notify('bumped-return', [DOMAIN]);
      expect(await repository.returnUncounted(batchId, ['bumped-return'], 60_000)).toBe(0);
      const after = await row('bumped-return');
      expect(after.claimed_batch_id).toBe(batchId);
      expect(after.not_before).toBeNull();
    });
  });
});
