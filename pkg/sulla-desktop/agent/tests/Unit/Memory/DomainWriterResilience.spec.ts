// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { CandidateIncompatible } from '../../../languagemodels/failures';
import { MemoryWriterInboxService } from '../../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../../memory/writerInbox/MemoryWriterInboxWakeHub';
import { DomainMemoryWriter } from '../../../memory/writers/DomainMemoryWriter';
import { DomainWriterMaterialFormatter } from '../../../memory/writers/DomainWriterMaterialFormatter';
import { DomainWriterRunPacer } from '../../../memory/writers/DomainWriterRunPacer';
import { GraphRegistryDomainWriterRunner } from '../../../memory/writers/DomainWriterRuntimeAdapters';
import { DomainWriterSession } from '../../../memory/writers/DomainWriterSession';
import { WriterFailureClassifier } from '../../../memory/writers/WriterFailureClassifier';

import type { MemoryDomain } from '../../../memory/writerInbox/MemoryDomainCatalog';
import type {
  DomainWriterGraphRunner,
  DomainWriterRunRequest,
  DomainWriterRunResult,
  WriterBookmarkStore,
  WriterMaterialSource,
  WriterTimerPort,
} from '../../../memory/writers/DomainWriterContracts';
import type { WriterMaterialMessage } from '../../../app/Repositories/DomainWriterMaterialRepository';

const silent = { info: () => undefined, warn: () => undefined };

class ManualTimers implements WriterTimerPort {
  readonly scheduled: Array<{ id: number; delayMs: number; callback: () => void }> = [];
  private nextId = 1;

  set(callback: () => void, delayMs: number): unknown {
    const id = this.nextId++;
    this.scheduled.push({ id, delayMs, callback });
    return id;
  }

  clear(handle: unknown): void {
    const idx = this.scheduled.findIndex(item => item.id === handle);
    if (idx >= 0) this.scheduled.splice(idx, 1);
  }

  flushNext(): boolean {
    const next = this.scheduled.shift();
    if (!next) return false;
    next.callback();
    return true;
  }
}

describe('Domain writer P0 resilience', () => {
  it('treats both input_limit and runtime_unavailable CandidateIncompatible as outages so threads are never silently parked', () => {
    const classifier = new WriterFailureClassifier();
    expect(classifier.isOutageError(new CandidateIncompatible('antigravity', 'input_limit', 'input too large'))).toBe(true);
    expect(classifier.isOutageError(new CandidateIncompatible('antigravity', 'runtime_unavailable', 'container required'))).toBe(true);
  });

  it('byte-budgets ranges below maxMessagesPerRange and keeps paging without stranding unread messages', async() => {
    const domain: MemoryDomain = 'projects';
    const maxBytes = 4_000;
    const formatter = new DomainWriterMaterialFormatter(4_000, undefined, maxBytes);

    const storedMessages: WriterMaterialMessage[] = Array.from({ length: 6 }, (_, i) => ({
      seq:      String(i + 1),
      role:     i % 2 === 0 ? 'user' : 'assistant',
      kind:     null,
      content:  `Turn ${ i + 1 }: ${ 'A'.repeat(900) }`,
      toolName: null,
      source:   null,
    }));

    const bookmarksMap = new Map<string, string>();
    const bookmarkAdvances: Array<{ expectedSeq: string; toSeq: string }> = [];
    const bookmarks: WriterBookmarkStore = {
      async lastReviewedSeq(d, cid) { return bookmarksMap.get(`${ d }|${ cid }`) ?? '0'; },
      async advance(req) {
        const key = `${ req.domain }|${ req.conversationId }`;
        bookmarksMap.set(key, req.toSeq);
        bookmarkAdvances.push({ expectedSeq: req.expectedSeq, toSeq: req.toSeq });
        return { advanced: true, lastReviewedSeq: req.toSeq };
      },
    };

    const material: WriterMaterialSource = {
      async conversationsForThread() { return [{ conversationId: 'conv-large', agentId: 'account-manager' }]; },
      async messagesAfter(_cid, afterSeq, limit) {
        return storedMessages.filter(m => Number(m.seq) > Number(afterSeq)).slice(0, limit);
      },
    };

    const seenPrompts: string[] = [];
    const graph: DomainWriterGraphRunner = {
      async run(req: DomainWriterRunRequest): Promise<DomainWriterRunResult> {
        seenPrompts.push(req.userMessage);
        return { completed: true, providerCompacted: false };
      },
    };

    const inboxRows = new Map<string, { threadId: string; attempts: number; claimed: boolean }>();
    const inboxRepo: any = {
      async notify(threadId: string) { inboxRows.set(threadId, { threadId, attempts: 0, claimed: false }); },
      async claimBatch() {
        const ready = [...inboxRows.values()].filter(r => !r.claimed);
        ready.forEach(r => { r.claimed = true; r.attempts++; });
        return ready.map(r => ({ threadId: r.threadId, notifyCount: 1, attempts: r.attempts, firstNotifiedAt: new Date(0), lastNotifiedAt: new Date(0) }));
      },
      async ack() { inboxRows.clear(); return { completed: 1, requeued: 0 }; },
      async release() { return 0; },
      async releaseThreads() { return 0; },
      async returnUncounted() { return 0; },
      async defer() { return []; },
      async postpone() { return 0; },
      async reclaimStale() { return []; },
      async counts() { return []; },
    };

    const inbox = new MemoryWriterInboxService(inboxRepo, new MemoryWriterInboxWakeHub(), { settleMs: 0 }, silent);
    const writer = new DomainMemoryWriter(
      domain,
      new DomainWriterSession(domain, 1, { lastPromptTokens: async() => null }, { drop: async() => undefined }, {}, () => 1, silent),
      'system prompt',
      [],
      inbox,
      material,
      bookmarks,
      graph,
      formatter,
      new ManualTimers(),
      { maxMessagesPerRange: 200 },
      silent,
    );

    await inbox.notify('thread-large');
    writer.start();
    writer.wake();
    await writer.idle();

    // Six 900-char messages cannot fit in one 4,000-byte encoded prompt, yet
    // 6 < maxMessagesPerRange (200). Writer MUST keep paging until seq 6 is reviewed.
    expect(seenPrompts.length).toBeGreaterThan(1);
    for (const prompt of seenPrompts) {
      expect(DomainWriterMaterialFormatter.encodedByteLength(prompt)).toBeLessThanOrEqual(maxBytes);
    }
    expect(bookmarksMap.get('projects|conv-large')).toBe('6');
    expect(bookmarkAdvances[bookmarkAdvances.length - 1].toSeq).toBe('6');
    expect(seenPrompts.join('\n')).toContain('Turn 1:');
    expect(seenPrompts.join('\n')).toContain('Turn 6:');
  });

  it('clips a single oversized UTF-8 message so progress never stalls', () => {
    const maxBytes = 3_000;
    const formatter = new DomainWriterMaterialFormatter(4_000, undefined, maxBytes);
    const huge: WriterMaterialMessage = {
      seq:      '1',
      role:     'user',
      kind:     null,
      content:  '📄'.repeat(2_000),
      toolName: null,
      source:   null,
    };
    const fitted = formatter.fitPrefix([huge], {
      domain:         'projects',
      threadId:       't-1',
      conversationId: 'c-1',
      agentId:        null,
      bookmarkSeq:    '0',
    });
    expect(fitted.messages).toHaveLength(1);
    expect(fitted.formatted).not.toBeNull();
    expect(DomainWriterMaterialFormatter.encodedByteLength(fitted.formatted!)).toBeLessThanOrEqual(maxBytes);
    expect(fitted.formatted).toContain('chars omitted');
  });

  it('applies bounded jitter to retry backoff when backoffJitterRatio is configured', async() => {
    const delays: number[] = [];
    const runWithSample = async(sample: number) => {
      const timers = new ManualTimers();
      const inboxRepo: any = {
        async claimBatch() {
          return [{ threadId: 't-jitter', notifyCount: 1, attempts: 1, firstNotifiedAt: new Date(0), lastNotifiedAt: new Date(0) }];
        },
        async ack() { return { completed: 0, requeued: 0 }; },
        async release() { return 0; },
        async releaseThreads() { return 1; },
        async returnUncounted() { return 0; },
        async defer() { return []; },
        async postpone() { return 0; },
        async reclaimStale() { return []; },
        async counts() { return []; },
      };
      const inbox = new MemoryWriterInboxService(inboxRepo, new MemoryWriterInboxWakeHub(), { settleMs: 0 }, silent);
      const writer = new DomainMemoryWriter(
        'human',
        new DomainWriterSession('human', 1, { lastPromptTokens: async() => null }, { drop: async() => undefined }, {}, () => 1, silent),
        'system',
        [],
        inbox,
        {
          conversationsForThread: async() => [{ conversationId: 'c-1', agentId: null }],
          messagesAfter:          async() => [{ seq: '1', role: 'user', kind: null, content: 'hello', toolName: null, source: null }],
        },
        { lastReviewedSeq: async() => '0', advance: async() => ({ advanced: true, lastReviewedSeq: '1' }) },
        { run: async() => { throw new Error('synthetic failure'); } },
        new DomainWriterMaterialFormatter(),
        timers,
        { backoffMs: 1_000, maxBackoffMs: 10_000, backoffJitterRatio: 0.25 },
        silent,
        () => 0,
        undefined,
        undefined,
        undefined,
        () => sample,
      );
      writer.start();
      writer.wake();
      await writer.idle();
      delays.push(timers.scheduled[0]?.delayMs ?? -1);
    };

    await runWithSample(0);   // 0.75x = 750ms
    await runWithSample(0.5); // 1.00x = 1000ms
    await runWithSample(1);   // 1.25x = 1250ms
    expect(delays).toEqual([750, 1000, 1250]);
  });

  it('DomainWriterRunPacer enforces max concurrency, start spacing, and AbortSignal cancellation', async() => {
    let clock = 1_000;
    const timers = new ManualTimers();
    const pacer = new DomainWriterRunPacer({
      maxConcurrentRuns:  2,
      minStartIntervalMs: 4_000,
      now:                () => clock,
      timers,
    });

    const starts: Array<{ id: number; at: number }> = [];
    const resolvers: Array<() => void> = [];
    const launch = (id: number, signal?: AbortSignal) => pacer.run(signal, () => {
      starts.push({ id, at: clock });
      return new Promise<number>(resolve => { resolvers.push(() => resolve(id)); });
    });

    const p1 = launch(1);
    const p2 = launch(2);
    const abort3 = new AbortController();
    const p3 = launch(3, abort3.signal);
    const p4 = launch(4);

    // Run 1 starts immediately; Run 2 waits 4_000ms for start spacing.
    await Promise.resolve();
    expect(starts).toEqual([{ id: 1, at: 1_000 }]);
    expect(pacer.activeCount).toBe(1);
    expect(pacer.queuedCount).toBe(3);

    // Aborting Run 3 while queued rejects it immediately without consuming a slot.
    abort3.abort();
    await expect(p3).rejects.toThrow('memory writer run was stopped');
    expect(pacer.queuedCount).toBe(2);

    // Advance 4_000ms -> Run 2 starts (now 2 active, maxConcurrentRuns reached; Run 4 waits).
    clock += 4_000;
    expect(timers.flushNext()).toBe(true);
    await Promise.resolve();
    expect(starts).toEqual([{ id: 1, at: 1_000 }, { id: 2, at: 5_000 }]);
    expect(pacer.activeCount).toBe(2);
    expect(pacer.queuedCount).toBe(1);

    // Complete Run 1 after 1_000ms -> slot frees, but Run 4 still respects remaining 3_000ms spacing.
    clock += 1_000;
    resolvers[0]();
    expect(await p1).toBe(1);
    expect(pacer.activeCount).toBe(1);
    expect(starts).toHaveLength(2);
    expect(timers.scheduled[0]?.delayMs).toBe(3_000);

    clock += 3_000;
    expect(timers.flushNext()).toBe(true);
    await Promise.resolve();
    expect(starts).toEqual([{ id: 1, at: 1_000 }, { id: 2, at: 5_000 }, { id: 4, at: 9_000 }]);

    resolvers[1]();
    resolvers[2]();
    expect(await p2).toBe(2);
    expect(await p4).toBe(4);
    expect(pacer.activeCount).toBe(0);
    expect(pacer.queuedCount).toBe(0);
  });

  it('bounds pacer queue wait within GraphRegistryDomainWriterRunner runTimeoutMs', async() => {
    const timers = new ManualTimers();
    const pacer = new DomainWriterRunPacer({ maxConcurrentRuns: 1, minStartIntervalMs: 0, timers });
    let releaseBlocker!: () => void;
    const blocker = pacer.run(undefined, () => new Promise<void>(resolve => { releaseBlocker = resolve; }));

    const runner = new GraphRegistryDomainWriterRunner({
      runTimeoutMs:     50,
      timers,
      pacer,
      exitAmbientScope: action => action(),
      createWriter:     async() => { throw new Error('must not start while queued past deadline'); },
    });

    const queuedRun = runner.run({
      domain:       'projects',
      threadId:     'memory-writer:projects:1',
      systemPrompt: 'system',
      userMessage:  'user',
      tools:        [],
    });

    await Promise.resolve();
    expect(pacer.activeCount).toBe(1);
    expect(pacer.queuedCount).toBe(1);

    // Fire the runTimeoutMs timer while queued behind the active holder.
    expect(timers.flushNext()).toBe(true);
    await expect(queuedRun).rejects.toThrow('memory writer run for projects timed out after 50ms');
    expect(pacer.queuedCount).toBe(0);

    releaseBlocker();
    await blocker;
    expect(pacer.activeCount).toBe(0);
  });
});
