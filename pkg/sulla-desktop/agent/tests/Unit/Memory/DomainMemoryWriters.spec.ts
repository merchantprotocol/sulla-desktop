// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The real inbox service, wake hub, runner, writers, sessions, formatter and prompt registry run
// here. Postgres (inbox rows, bookmarks, conversation messages, domain memory) is an in-memory
// fake with the same semantics, and the model run is a fake boundary. Fixtures are synthetic.
import { describe, expect, it } from 'vitest';

import { MemoryDomainCatalog } from '../../../memory/writerInbox/MemoryDomainCatalog';
import { MemoryWriterInboxService } from '../../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../../memory/writerInbox/MemoryWriterInboxWakeHub';
import { TurnFinishedMemoryNotifier } from '../../../memory/writerInbox/TurnFinishedMemoryNotifier';
import { DomainMemoryWriter } from '../../../memory/writers/DomainMemoryWriter';
import { DomainPromptRegistry } from '../../../memory/writers/DomainPromptRegistry';
import { DomainWriterMaterialFormatter } from '../../../memory/writers/DomainWriterMaterialFormatter';
import { DomainWriterSession } from '../../../memory/writers/DomainWriterSession';
import { MemoryWriterRunner } from '../../../memory/writers/MemoryWriterRunner';

import type { MemoryDomain } from '../../../memory/writerInbox/MemoryDomainCatalog';
import type {
  DomainWriterGraphRunner, DomainWriterRunRequest, DomainWriterRunResult, WriterBookmarkStore,
  WriterContextUsageProbe, WriterMaterialSource, WriterProviderSessionDropper, WriterTimerPort,
} from '../../../memory/writers/DomainWriterContracts';
import type { WriterConversationRef, WriterMaterialMessage } from '../../../app/Repositories/DomainWriterMaterialRepository';

const silent = { info: () => undefined, warn: () => undefined };

/** In-memory memory_writer_inbox with the repository's semantics (generation, claim, defer, ack). */
class InMemoryInboxRepository {
  readonly rows = new Map<string, {
    domain: MemoryDomain; threadId: string; notifyCount: number; attempts: number; generation: number;
    claimedGeneration: number | null; batchId: string | null; firstNotifiedAt: Date; lastNotifiedAt: Date; deferred: boolean;
  }>();

  async notify(threadId: string, domains: readonly MemoryDomain[]): Promise<void> {
    for (const domain of domains) {
      const key = `${ domain }|${ threadId }`;
      const row = this.rows.get(key);
      if (row) {
        row.notifyCount++; row.generation++; row.lastNotifiedAt = new Date(); row.deferred = false;
      } else {
        this.rows.set(key, {
          domain, threadId, notifyCount: 1, attempts: 0, generation: 1, claimedGeneration: null, batchId: null,
          firstNotifiedAt: new Date(), lastNotifiedAt: new Date(), deferred: false,
        });
      }
    }
  }

  async claimBatch(domain: MemoryDomain, batchId: string) {
    const claimed = [...this.rows.values()].filter(row => row.domain === domain && row.batchId === null && !row.deferred);
    for (const row of claimed) {
      row.batchId = batchId; row.claimedGeneration = row.generation; row.attempts++;
    }
    return claimed.map(row => ({
      threadId: row.threadId, notifyCount: row.notifyCount, attempts: row.attempts, firstNotifiedAt: row.firstNotifiedAt, lastNotifiedAt: row.lastNotifiedAt,
    }));
  }

  async ack(batchId: string) {
    let completed = 0; let requeued = 0;
    for (const [key, row] of [...this.rows]) {
      if (row.batchId !== batchId) continue;
      if (row.generation === row.claimedGeneration) { this.rows.delete(key); completed++ } else { row.batchId = null; row.attempts = 0; requeued++ }
    }
    return { completed, requeued };
  }

  async defer(batchId: string, threadIds: readonly string[], _delayMs: number, maxAttempts: number) {
    const released: string[] = [];
    for (const row of this.rows.values()) {
      if (row.batchId === batchId && threadIds.includes(row.threadId) && row.attempts < maxAttempts) {
        row.batchId = null; row.deferred = true; released.push(row.threadId);
      }
    }
    return released;
  }

  async release(batchId: string) {
    let released = 0;
    for (const row of this.rows.values()) if (row.batchId === batchId) { row.batchId = null; released++ }
    return released;
  }

  /** The deferral window has passed. */
  undefer(): void {
    for (const row of this.rows.values()) row.deferred = false;
  }

  async reclaimStale() { return [] }
  async counts() { return [] }
}

/** Manual timers: nothing fires until the test flushes them. */
class ManualTimers implements WriterTimerPort {
  readonly pending = new Map<number, () => void>();
  private next = 1;
  set(callback: () => void): unknown { const id = this.next++; this.pending.set(id, callback); return id }
  clear(handle: unknown): void { this.pending.delete(handle as number) }
  flush(): void {
    const callbacks = [...this.pending.values()];
    this.pending.clear();
    for (const callback of callbacks) callback();
  }
}

class InMemoryMaterial implements WriterMaterialSource {
  readonly conversations = new Map<string, WriterConversationRef[]>();
  readonly messages = new Map<string, WriterMaterialMessage[]>();
  private seq = 0;

  addTurn(threadId: string, texts: string[]): void {
    const conversationId = `conv-${ threadId }`;
    if (!this.conversations.has(threadId)) this.conversations.set(threadId, [{ conversationId, agentId: 'synthetic-agent' }]);
    const list = this.messages.get(conversationId) ?? [];
    texts.forEach((text, index) => list.push({
      seq: String(++this.seq), role: index % 2 ? 'assistant' : 'user', kind: null, content: text, toolName: null, source: null,
    }));
    this.messages.set(conversationId, list);
  }

  async conversationsForThread(threadId: string) { return this.conversations.get(threadId) ?? [] }
  async messagesAfter(conversationId: string, afterSeq: string, limit: number) {
    return (this.messages.get(conversationId) ?? []).filter(m => BigInt(m.seq) > BigInt(afterSeq)).slice(0, limit);
  }
}

/** Same compare-and-set semantics as MultiDomainObservationBookmarkRepository.advance. */
class InMemoryBookmarks implements WriterBookmarkStore {
  readonly values = new Map<string, string>();
  advances = 0;
  async lastReviewedSeq(domain: MemoryDomain, conversationId: string) { return this.values.get(`${ domain }|${ conversationId }`) ?? '0' }
  async advance(request: { domain: MemoryDomain; conversationId: string; expectedSeq: string; toSeq: string }) {
    const key = `${ request.domain }|${ request.conversationId }`;
    const stored = this.values.get(key) ?? '0';
    if (stored !== request.expectedSeq || BigInt(stored) >= BigInt(request.toSeq)) return { advanced: false, lastReviewedSeq: stored };
    this.values.set(key, request.toSeq);
    this.advances++;
    return { advanced: true, lastReviewedSeq: request.toSeq };
  }
}

/**
 * Fake model run that writes one domain-memory row per range through a store keyed like the
 * real duplicate key (domain, conversation, from_seq, to_seq, content). Can be told to crash
 * after its write committed, before the writer advances the bookmark.
 */
class RecordingGraph implements DomainWriterGraphRunner {
  readonly requests: DomainWriterRunRequest[] = [];
  readonly memory = new Map<string, number>();
  crashAfterWrite = 0;
  compactNext = false;

  async run(request: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
    this.requests.push(request);
    const provenance = /source_conversation_id: (\S+)\n- source_agent_id: \S+\n- from_seq: (\d+)\n- to_seq: (\d+)/.exec(request.userMessage);
    const key = `${ request.domain }|${ provenance?.slice(1).join('|') }|synthetic sentence`;
    this.memory.set(key, (this.memory.get(key) ?? 0) + 1);
    if (this.crashAfterWrite > 0) {
      this.crashAfterWrite--;
      throw new Error('synthetic provider crash after commit');
    }
    const providerCompacted = this.compactNext;
    this.compactNext = false;
    return { completed: true, providerCompacted };
  }

  /** Rows as the storage dedupe key would leave them: one per distinct key. */
  get distinctRows(): number { return this.memory.size }
}

class FixedUsage implements WriterContextUsageProbe {
  promptTokens: number | null = 1_000;
  async lastPromptTokens() { return this.promptTokens }
}

class RecordingDropper implements WriterProviderSessionDropper {
  readonly dropped: string[] = [];
  async drop(threadId: string) { this.dropped.push(threadId) }
}

function harness(options: { domains?: readonly MemoryDomain[] } = {}) {
  const repository = new InMemoryInboxRepository();
  const wakeTimers = new ManualTimers();
  const wakeHub = new MemoryWriterInboxWakeHub(wakeTimers, () => 0, silent);
  let batchCounter = 0;
  const inbox = new MemoryWriterInboxService(repository as any, wakeHub, { settleMs: 0, maxAttempts: 2 }, silent,
    { every: () => null, cancel: () => undefined }, 'owner-test', () => `batch-${ ++batchCounter }`, () => 0);
  const material = new InMemoryMaterial();
  const bookmarks = new InMemoryBookmarks();
  const graph = new RecordingGraph();
  const usage = new FixedUsage();
  const dropper = new RecordingDropper();
  const retryTimers = new ManualTimers();
  const prompts = new DomainPromptRegistry();
  const sessions = new Map<MemoryDomain, DomainWriterSession>();
  let created = 0;
  let clock = 1_000;
  let writerTime = 0;
  const runner = new MemoryWriterRunner(inbox, (domain, bootEpoch) => {
    created++;
    const session = new DomainWriterSession(domain, bootEpoch, usage, dropper, { contextWindowTokens: 100_000, resetRatio: 0.75 }, () => ++clock, silent);
    sessions.set(domain, session);
    return new DomainMemoryWriter(domain, session, prompts.promptFor(domain), ['exec'], inbox, material, bookmarks, graph,
      new DomainWriterMaterialFormatter(), retryTimers, { maxMessagesPerRange: 50, backoffMs: 10, maxBackoffMs: 10 }, silent, () => writerTime);
  }, silent, () => 1_000);
  const claims: { domain: MemoryDomain; size: number }[] = [];
  const realClaim = inbox.claimBatch.bind(inbox);
  inbox.claimBatch = async(domain: MemoryDomain) => {
    const batch = await realClaim(domain);
    if (batch) claims.push({ domain, size: batch.threadIds.length });
    return batch;
  };
  const settle = async() => {
    for (let i = 0; i < 50; i++) {
      await new Promise(resolve => setImmediate(resolve));
      await runner.idle();
    }
  };
  return {
    /** Move the writers' clock past their retry backoff. */
    advance: (ms: number) => { writerTime += ms },
    repository, wakeTimers, inbox, material, bookmarks, graph, usage, dropper, retryTimers, runner, sessions, claims, prompts, settle,
    get created() { return created },
    domains: options.domains ?? MemoryDomainCatalog.ALL,
  };
}

describe('MemoryWriterRunner', () => {
  it('starts exactly eight singleton writers and keeps eight after 100 notifications', async() => {
    // risk: a writer per conversation/agent multiplies model sessions and duplicate memory writes
    const h = harness();
    await h.runner.start();
    await h.runner.start();
    expect(h.runner.writerCount).toBe(8);
    expect(h.created).toBe(8);

    for (let i = 0; i < 100; i++) await h.inbox.notify(`thread-${ i }`);
    h.wakeTimers.flush();
    await h.settle();

    expect(h.runner.writerCount).toBe(8);
    expect(h.created).toBe(8);
    expect(MemoryDomainCatalog.ALL.map(domain => h.runner.writer(domain)?.threadId)).toEqual(
      MemoryDomainCatalog.ALL.map(domain => `memory-writer:${ domain }:1000`));
  });
});

describe('DomainMemoryWriter batching', () => {
  it('turns a 100-thread burst into one batch per domain listing all 100 thread ids', async() => {
    // risk: one wake-up and model session per finished turn instead of one batch
    const h = harness();
    await h.runner.start();
    for (let i = 0; i < 100; i++) {
      h.material.addTurn(`thread-${ i }`, [`synthetic question ${ i }`, `synthetic answer ${ i }`]);
      await h.inbox.notify(`thread-${ i }`);
    }
    // A burst arms at most one wake timer per domain.
    expect(h.wakeTimers.pending.size).toBe(8);
    h.wakeTimers.flush();
    await h.settle();

    for (const domain of MemoryDomainCatalog.ALL) {
      expect(h.claims.filter(claim => claim.domain === domain)).toEqual([{ domain, size: 100 }]);
    }
    expect(h.repository.rows.size).toBe(0);
    expect(h.graph.requests).toHaveLength(800);
    expect(h.bookmarks.advances).toBe(800);
  });

  it('defers a thread with nothing past the bookmark once, then acks it', async() => {
    // risk: a turn whose messages were not persisted yet is dropped, or is retried forever
    const h = harness();
    await h.runner.start();
    await h.inbox.notify('thread-unsaved');
    h.wakeTimers.flush();
    await h.settle();

    expect(h.graph.requests).toHaveLength(0);
    expect(h.repository.rows.size).toBe(8);

    h.repository.undefer();
    for (const domain of MemoryDomainCatalog.ALL) h.runner.writer(domain)?.wake();
    await h.settle();

    expect(h.repository.rows.size).toBe(0);
    expect(h.claims.filter(claim => claim.domain === 'human')).toHaveLength(2);
  });
});

describe('DomainMemoryWriter retry safety', () => {
  it('re-reviews a crashed range on retry without a second memory row or a second bookmark move', async() => {
    // risk: data accuracy, a retry writes the same memory twice
    const h = harness();
    await h.runner.start();
    h.material.addTurn('thread-crash', ['synthetic fact stated', 'synthetic acknowledgement']);
    h.graph.crashAfterWrite = 1;
    await h.inbox.notify('thread-crash');
    h.wakeTimers.flush();
    await h.settle();

    // One domain crashed after its write committed and released the batch for retry.
    expect([...h.repository.rows.values()].filter(row => row.batchId === null)).toHaveLength(1);
    h.advance(10);
    h.retryTimers.flush();
    h.wakeTimers.flush();
    await h.settle();

    expect(h.repository.rows.size).toBe(0);
    expect(h.graph.requests).toHaveLength(9);
    expect(h.graph.distinctRows).toBe(8);
    expect(h.bookmarks.advances).toBe(8);

    // A repeat notify with nothing new past the bookmark never reaches the model again.
    await h.inbox.notify('thread-crash');
    h.wakeTimers.flush();
    await h.settle();
    expect(h.graph.requests).toHaveLength(9);
  });
});

describe('DomainWriterSession reset', () => {
  it('rotates the thread and seeds the new session with only the domain prompt and new DB material', async() => {
    // risk: a reset carries transcript or a summary forward instead of starting from prompt + DB
    const h = harness();
    await h.runner.start();
    h.material.addTurn('thread-a', ['synthetic first range text', 'ok']);
    h.usage.promptTokens = 80_000;
    await h.inbox.notify('thread-a');
    h.wakeTimers.flush();
    await h.settle();

    const human = h.runner.writer('human')!;
    const firstThread = 'memory-writer:human:1000';
    expect(human.threadId).not.toBe(firstThread);
    expect(human.threadId).toMatch(/^memory-writer:human:\d+$/);
    expect(h.dropper.dropped).toContain(firstThread);

    h.usage.promptTokens = 1_000;
    h.material.addTurn('thread-b', ['synthetic second range text', 'ok']);
    await h.inbox.notify('thread-b');
    h.wakeTimers.flush();
    await h.settle();

    const afterReset = h.graph.requests.filter(request => request.domain === 'human').at(-1)!;
    expect(afterReset.threadId).toBe(human.threadId);
    expect(afterReset.systemPrompt).toBe(h.prompts.promptFor('human'));
    expect(afterReset.userMessage).toContain('synthetic second range text');
    expect(afterReset.userMessage).not.toContain('synthetic first range text');
  });

  it('resets when the provider compacted its own context', async() => {
    // risk: a provider-compacted summary silently becomes the writer's memory of earlier ranges
    const h = harness();
    await h.runner.start();
    h.material.addTurn('thread-c', ['synthetic text', 'ok']);
    h.graph.compactNext = true;
    await h.inbox.notify('thread-c');
    h.wakeTimers.flush();
    await h.settle();

    expect(h.dropper.dropped).toHaveLength(1);
    expect(h.runner.stats().reduce((sum, stats) => sum + stats.resets, 0)).toBe(1);
  });

  it('keeps the session below the threshold', async() => {
    // risk: needless resets throw away the cached prompt prefix every run
    const h = harness();
    await h.runner.start();
    h.material.addTurn('thread-d', ['synthetic text', 'ok']);
    h.usage.promptTokens = 74_999;
    await h.inbox.notify('thread-d');
    h.wakeTimers.flush();
    await h.settle();

    expect(h.dropper.dropped).toEqual([]);
    expect(h.runner.writer('world')?.threadId).toBe('memory-writer:world:1000');
  });
});

describe('TurnFinishedMemoryNotifier self-notification guard', () => {
  it('never queues a memory-writer thread and still queues ordinary threads', async() => {
    // risk: a writer's own turn re-enters the inbox and the writers wake themselves forever
    const notified: string[] = [];
    const logged: string[] = [];
    const notifier = new TurnFinishedMemoryNotifier(
      () => ({ notify: async(threadId: string) => { notified.push(threadId) } }) as any,
      { injectsObservations: async() => true },
      () => '',
      { info: (line: unknown) => { logged.push(String(line)) }, warn: () => undefined },
    );

    expect(await notifier.deliver('memory-writer:human:1797', '')).toBe(false);
    expect(await notifier.deliver('memory-writer:observation:1', 'some-agent')).toBe(false);
    expect(await notifier.deliver('thread_synthetic_1', '')).toBe(true);

    expect(notified).toEqual(['thread_synthetic_1']);
    expect(logged.filter(line => line.includes('"reason":"memory_writer_thread"'))).toHaveLength(2);
  });
});
