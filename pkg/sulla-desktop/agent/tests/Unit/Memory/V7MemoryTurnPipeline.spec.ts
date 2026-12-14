// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { GoldfishFeedbackParser } from '../../../memory/GoldfishFeedbackParser';
import { QuotaExceeded } from '../../../languagemodels/failures';
import { SubconsciousWriterGate, WriterGateRejectedError } from '../../../services/SubconsciousWriterGate';
import { V7MemoryOutputUnwrapper, V7MemoryWriteFilter } from '../../../memory/V7MemoryOutputUnwrapper';
import { V7MemoryRunLog, V7MemoryScheduler, V7MemoryTurnPipeline, type V7MemoryAgents, type V7MemoryTurnInput, type V7MemoryStore } from '../../../memory/V7MemoryTurnPipeline';
import { SubconsciousWriterGate } from '../../../services/SubconsciousWriterGate';

const write = { episodes: [{ id: 'episode' }], items: [], evidence: [] } as any;
const input = (turnId = 'turn-1'): V7MemoryTurnInput => ({ state: { messages: [{ role: 'user', content: 'A substantial statement worth remembering.' }], metadata: {} }, threadId: 'thread-1', turnId, contextWindow: 30, coalescedTurns: 1 });
const store = (append = vi.fn(async () => ({ accepted: true, episodes: 1, items: 0, evidence: 0 }))) => ({ validate: vi.fn(async () => ({ ok: true, write })), append }) as unknown as V7MemoryStore;
const agents = (overrides: Partial<V7MemoryAgents> = {}): V7MemoryAgents => ({ elephantDraft: vi.fn(async () => '{"draft":true}'), goldfish: vi.fn(async () => '{"issues":[{"kind":"vague_text","note":"clarify"}]}'), elephantFinal: vi.fn(async () => '{"final":true}'), ...overrides });

describe('v7 per-turn memory behavior', () => {
  it.each([
    ['goldfish fails', { goldfish: vi.fn(async () => { throw new Error('private transcript sentinel') }) }, 2],
    ['elephant-final fails', { elephantFinal: vi.fn(async () => { throw new Error('private transcript sentinel') }) }, 3],
  ])('appends the validated draft exactly once when %s', async (_failure, failure, calls) => {
    // risk: memory loss if a downstream model failure prevents a valid draft from being persisted
    const writer = store();
    const model = agents(failure);
    const logLines: string[] = [];
    const pipeline = new V7MemoryTurnPipeline(model, writer, new V7MemoryRunLog(line => logLines.push(line)));
    await expect(pipeline.run(input())).resolves.toMatchObject({ outcome: 'draft-fallback', calls, covered: true });
    expect(logLines.join(' ')).not.toContain('private transcript sentinel');
    expect(writer.append).toHaveBeenCalledTimes(1);
    expect(writer.append).toHaveBeenCalledWith(write);
  });

  it('does not write storage error messages into run logs', async () => {
    // risk: database/provider exceptions can include private memory or transcript text
    const logLines: string[] = [];
    const writer = store(vi.fn(async () => { throw new Error('private append payload'); }));
    const model = agents({ goldfish: vi.fn(async () => '{"issues":[]}') });
    const pipeline = new V7MemoryTurnPipeline(model, writer, new V7MemoryRunLog(line => logLines.push(line)));
    await expect(pipeline.run(input())).resolves.toMatchObject({ outcome: 'failed' });
    expect(logLines.join(' ')).not.toContain('private append payload');
  });

  it('coalesces turns during an active run and starts one latest-wins run with a widened window', async () => {
    // risk: concurrent completions duplicate writes or silently skip newer turns
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const runs: V7MemoryTurnInput[] = [];
    const pipeline = { run: vi.fn(async (value: V7MemoryTurnInput) => { runs.push(value); if (runs.length === 1) await first; return { outcome: 'draft' as const, calls: 1, covered: true }; }) };
    const scheduler = new V7MemoryScheduler(pipeline, { run: task => task() }, new V7MemoryRunLog(() => undefined));
    const state = { messages: Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: `${i}` })), metadata: {} };
    scheduler.submit('thread', state, 'turn-1');
    await Promise.resolve();
    scheduler.submit('thread', state, 'turn-2');
    for (let i = 0; i < 35; i++) state.messages.push({ role: 'user', content: `latest-${i}` });
    scheduler.submit('thread', state, 'turn-3');
    expect(scheduler.snapshot('thread')).toMatchObject({ running: true, pendingTurns: 2 });
    release();
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(runs[1]).toMatchObject({ turnId: 'turn-3', coalescedTurns: 2, contextWindow: 37 });
    expect(runs[1].state.messages).toHaveLength(75);
    expect(runs[0].state.messages).toHaveLength(40);
  });

  it('bounds the writer queue, drops its oldest waiter and expires stale waiters', async () => {
    // risk: a burst of subconscious writers starves foreground model calls indefinitely
    let now = 0;
    const gate = new SubconsciousWriterGate({ maxConcurrent: 1, maxQueue: 2, maxWaitMs: 5, now: () => now });
    let release!: () => void;
    const active = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
    let firstStarted = false;
    const oldest = gate.run(async () => { firstStarted = true; });
    const second = gate.run(async () => undefined);
    const newest = gate.run(async () => undefined);
    await expect(oldest).rejects.toMatchObject({ reason: 'dropped' });
    expect(gate.snapshot()).toEqual({ active: 1, waiting: 2 });
    now = 6;
    release();
    await active;
    await expect(second).rejects.toMatchObject({ reason: 'expired' });
    await expect(newest).rejects.toMatchObject({ reason: 'expired' });
    expect(firstStarted).toBe(false);
    expect(gate.snapshot()).toEqual({ active: 0, waiting: 0 });
  });

  it('keeps high-priority Dreamer ahead of normal waiters and evicts normal waiters first when full', async () => {
    const gate = new SubconsciousWriterGate({ maxConcurrent: 1, maxQueue: 2, maxWaitMs: 60_000 });
    let release!: () => void;
    const active = gate.run(() => new Promise<void>(resolve => { release = resolve; }));
    const order: string[] = [];

    const normal1 = gate.run(async () => { order.push('normal-1'); });
    const high = gate.run(async () => { order.push('dreamer'); }, { priority: 'high' });
    const normal2 = gate.run(async () => { order.push('normal-2'); });

    await expect(normal1).rejects.toMatchObject({ reason: 'dropped' });
    release();
    await Promise.all([active, high, normal2]);
    expect(order).toEqual(['dreamer', 'normal-2']);
  });

  it('unwraps <AGENT_DONE> and markdown fences across V7 parsers without corrupting valid JSON or leaking transcript text', async () => {
    expect(V7MemoryOutputUnwrapper.unwrap('<AGENT_DONE>\n```json\n{"episodes":[]}\n```\n</AGENT_DONE>')).toBe('{"episodes":[]}');
    expect(V7MemoryOutputUnwrapper.unwrap('<AGENT_DONE>{"episodes":[]}')).toBe('{"episodes":[]}');
    expect(V7MemoryOutputUnwrapper.unwrap('<AGENT_DONE></AGENT_DONE>')).toBe('');
    const quotedTagJson = '{"text":"The protocol uses <AGENT_DONE>complete</AGENT_DONE>."}';
    expect(V7MemoryOutputUnwrapper.unwrap(quotedTagJson)).toBe(quotedTagJson);

    const feedback = new GoldfishFeedbackParser().parse('<AGENT_DONE>{"issues":[{"kind":"vague_text","target":null,"note":"be specific"}]}</AGENT_DONE>');
    expect(feedback?.issues).toHaveLength(1);

    const logLines: string[] = [];
    const writer = {
      validate: vi.fn(async () => ({ ok: false as const, reason: 'episode contains an unknown subject slug: private-sentinel-project' })),
      append:   vi.fn(),
    } as unknown as V7MemoryStore;
    const pipeline = new V7MemoryTurnPipeline(agents(), writer, new V7MemoryRunLog(line => logLines.push(line)));
    await expect(pipeline.run(input())).resolves.toMatchObject({ outcome: 'rejected', calls: 2 });
    const combined = logLines.join('\n');
    expect(combined).toContain('"validationCode":"unknown_subject"');
    expect(combined).not.toContain('private-sentinel-project');
  });

  it('skips workflow response nodes and automated pings while preserving real human and delegated turns', () => {
    expect(V7MemoryWriteFilter.shouldSkip('spawn-agent-workflow-node-dreamer-done-1797019586223-0', [{ role: 'user', content: 'Dreamer pass finished.' }])).toBe('workflow-thread');
    expect(V7MemoryWriteFilter.shouldSkip('workflow-subwf-node-1-1797019586223', [{ role: 'user', content: 'Run sub-workflow' }])).toBe('workflow-thread');
    expect(V7MemoryWriteFilter.shouldSkip('thread_1', [{ role: 'user', content: 'Real human prompt' }, { role: 'user', content: 'Automatic 15-minute heartbeat (not typed by the manager)' }])).toBe('automated-ping');
    expect(V7MemoryWriteFilter.shouldSkip('thread_1', [{ role: 'user', content: '[parent message from sulla-desktop] Direct child lifecycle notice: child entered idle' }])).toBe('automated-ping');
    expect(V7MemoryWriteFilter.shouldSkip('thread_1', [{ role: 'user', content: 'Orphaned child result: job agent-job-1 settled' }])).toBe('automated-ping');
    expect(V7MemoryWriteFilter.shouldSkip('thread_1', [{ role: 'user', content: 'Orchestrator heartbeat (automatic, set Dec 12, 2026 1:11 PM CST, every 15 minutes): check two active jobs' }])).toBe('automated-ping');
    expect(V7MemoryWriteFilter.shouldSkip('thread_1', [{ role: 'user', content: 'Orchestrator wait completed: still waiting for quick-fixer' }])).toBe('automated-ping');

    // Real human turns, workflow-themed task slugs, and human questions mentioning heartbeat stay enabled.
    expect(V7MemoryWriteFilter.shouldSkip('thread_1796834569601_ukb3lk', [{ role: 'user', content: 'Summarize the model allocation updates in order.' }])).toBeNull();
    expect(V7MemoryWriteFilter.shouldSkip('spawn-agent-sulla-fixes-1796601361857-0', [{ role: 'user', content: 'Proceed with local Dev only, do not merge to main.' }])).toBeNull();
    expect(V7MemoryWriteFilter.shouldSkip('spawn-agent-workflow-audit-1797016816851-0', [{ role: 'user', content: 'Audit the workflow state machine.' }])).toBeNull();
    expect(V7MemoryWriteFilter.shouldSkip('thread_1', [{ role: 'user', content: 'Orchestrator heartbeat settings need to change to every 30 minutes.' }])).toBeNull();
  });

  it('applies exponential cooldown, preserves pending turns during cooldown, widens recovery losslessly, and clears on clearCooldown()', async () => {
    let now = 10_000;
    const runs: V7MemoryTurnInput[] = [];
    let fail = true;
    const logLines: string[] = [];
    const pipeline = {
      run: vi.fn(async (value: V7MemoryTurnInput) => {
        runs.push(value);
        if (fail) return { outcome: 'rejected' as const, calls: 1, covered: false, providerError: true };
        return { outcome: 'draft' as const, calls: 1, covered: true };
      }),
    };
    const scheduler = new V7MemoryScheduler(pipeline, { run: task => task() }, new V7MemoryRunLog(line => logLines.push(line)), {
      baseWindow: 30, maxWindow: 120, baseCooldownMs: 30_000, maxCooldownMs: 120_000, now: () => now,
    });
    const state = { messages: Array.from({ length: 80 }, (_, i) => ({ role: 'user', content: `m${ i }` })), metadata: {} };

    // First run succeeds -> rememberedThrough = 80
    fail = false;
    scheduler.submit('t1', state, 'turn-1');
    await vi.waitFor(() => expect(runs).toHaveLength(1));

    // Append 50 messages -> next run fails with provider error -> activates 30s cooldown
    for (let i = 0; i < 50; i++) state.messages.push({ role: 'user', content: `extra-${ i }` });
    fail = true;
    scheduler.submit('t1', state, 'turn-2');
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(scheduler.snapshot('t1')?.cooldownUntilMs).toBe(40_000);

    // During cooldown -> turn is deferred (preserved as pending, NOT dropped)
    now = 25_000;
    scheduler.submit('t1', state, 'turn-3');
    expect(runs).toHaveLength(2);
    expect(scheduler.snapshot('t1')?.pendingTurns).toBe(1);
    expect(logLines.join('\n')).toContain('"outcome":"cooldown-skipped"');

    // Switching provider clears cooldown immediately and drains the deferred turn with full widened window (52 = 130 - 80 + 2).
    fail = false;
    scheduler.clearCooldown();
    await vi.waitFor(() => expect(runs).toHaveLength(3));
    expect(runs[2].contextWindow).toBe(52);
    expect(scheduler.snapshot('t1')?.cooldownUntilMs).toBe(0);
    expect(scheduler.snapshot('t1')?.rememberedThrough).toBe(130);
  });

  it('recognizes BaseNode-wrapped and typed QuotaExceeded errors, propagates goldfish quota errors, and prevents stale completions or short errors from lowering a 15m cooldown', async () => {
    let now = 50_000;
    const logLines: string[] = [];
    // Simulate BaseNode wrapping an error into userMessage + cause.
    const wrappedQuota = new Error('The selected model provider has no usable quota. Check your plan or billing.', {
      cause: new QuotaExceeded('grok', { status: 429 }),
    });
    const pipeline = new V7MemoryTurnPipeline(
      agents({
        elephantDraft: vi.fn(async () => { throw wrappedQuota }),
      }),
      store(),
      new V7MemoryRunLog(line => logLines.push(line)),
      { now: () => now },
    );
    const scheduler = new V7MemoryScheduler(pipeline, { run: task => task() }, new V7MemoryRunLog(line => logLines.push(line)), {
      baseCooldownMs: 30_000, maxCooldownMs: 300_000, now: () => now,
    });
    const state = { messages: [{ role: 'user', content: 'Hello there' }], metadata: {} };

    scheduler.submit('t-quota', state, 'turn-q1');
    await vi.waitFor(() => expect(scheduler.snapshot('t-quota')?.cooldownUntilMs).toBe(50_000 + 900_000));
    expect(logLines.join('\n')).toContain('"reason":"quota-exhausted"');

    // Goldfish quota exhaustion still appends the validated draft (covered=true) AND propagates quotaExhausted=true.
    const goldfishQuotaPipeline = new V7MemoryTurnPipeline(
      agents({
        goldfish: vi.fn(async () => { throw new QuotaExceeded('grok', { status: 429 }) }),
      }),
      store(),
      new V7MemoryRunLog(),
      { now: () => now },
    );
    const gfResult = await goldfishQuotaPipeline.run(input());
    expect(gfResult).toMatchObject({ outcome: 'draft-fallback', covered: true, providerError: true, quotaExhausted: true });

    // Stale concurrent completion must not clear a newer 15-min cooldown.
    let resolveStale!: (v: any) => void;
    const stalePromise = new Promise<any>(r => { resolveStale = r });
    let callNum = 0;
    const raceScheduler = new V7MemoryScheduler(
      {
        run: vi.fn(() => {
          callNum += 1;
          if (callNum === 1) return stalePromise;
          return Promise.resolve({ outcome: 'rejected' as const, calls: 1, covered: false, providerError: true, quotaExhausted: true });
        }),
      },
      { run: task => task() },
      new V7MemoryRunLog(),
      { baseCooldownMs: 30_000, maxCooldownMs: 300_000, now: () => now },
    );
    raceScheduler.submit('thread-stale', state, 'turn-s1');
    raceScheduler.submit('thread-quota', state, 'turn-q2');
    await vi.waitFor(() => expect(raceScheduler.snapshot('thread-quota')?.cooldownUntilMs).toBe(50_000 + 900_000));
    resolveStale({ outcome: 'draft', calls: 1, covered: true });
    await vi.waitFor(() => expect(raceScheduler.snapshot('thread-stale')?.running).toBe(false));
    expect(raceScheduler.snapshot('thread-quota')?.cooldownUntilMs).toBe(50_000 + 900_000);
    raceScheduler.clearCooldown();
    scheduler.clearCooldown();
  });

  it('never evicts a high-priority Dreamer waiter when a normal-priority burst fills SubconsciousWriterGate', async () => {
    const gate = new SubconsciousWriterGate({ maxConcurrent: 1, maxQueue: 1 });
    let releaseActive!: () => void;
    const activeDone = gate.run(() => new Promise<void>(r => { releaseActive = r }));
    const highRun = vi.fn(async () => 'dreamer-ok');
    const highPromise = gate.run(highRun, { priority: 'high' });
    // Queue is now full with 1 high-priority waiter; normal newcomer must be rejected instead of evicting high.
    await expect(gate.run(async () => 'normal', { priority: 'normal' })).rejects.toBeInstanceOf(WriterGateRejectedError);
    releaseActive();
    await activeDone;
    await expect(highPromise).resolves.toBe('dreamer-ok');
  });
});
