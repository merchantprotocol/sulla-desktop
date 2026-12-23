// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentTranscriptBatchAccumulator, type AgentTranscriptBatchEntry } from '@pkg/agent/services/AgentTranscriptBatchAccumulator';

function entry(bytes = 1): AgentTranscriptBatchEntry {
  return {
    line: { line: '{}\n', bytes, sourceOffset: 0, message: {} as never },
    afterPersisted: vi.fn(),
  };
}

// Story: Agent transcript lines are saved exactly once and stay readable even when the DB is slow
// Asked: 2026-12-23 · Source: slow-backend follow-ups epic, PR #4492 test brief
// Catches: rows waiting forever, oversized batches, failed rows retained in memory, overflow accepted, or reads seeing a flush as drained
describe('AgentTranscriptBatchAccumulator', () => {
  it('flushes after 250 ms and immediately at 200 rows', async() => {
    vi.useFakeTimers();
    const persist = vi.fn(async() => undefined);
    const accumulator = new AgentTranscriptBatchAccumulator(persist);
    accumulator.add('delayed', [entry()]);
    await vi.advanceTimersByTimeAsync(249);
    expect(persist).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(persist).toHaveBeenCalledWith('delayed', expect.any(Array));

    const fullBatch = Array.from({ length: 200 }, () => entry());
    accumulator.add('full', fullBatch);
    await vi.advanceTimersByTimeAsync(0);
    expect(persist).toHaveBeenCalledWith('full', fullBatch);
    vi.useRealTimers();
  });

  it('discards failed entries, reports the failure, and stops reporting pending', async() => {
    const failure = new Error('database slow');
    const onFailure = vi.fn();
    const accumulator = new AgentTranscriptBatchAccumulator(async() => { throw failure }, undefined, () => false, onFailure);
    accumulator.add('thread', [entry(9), entry(11)]);
    await expect(accumulator.flushThread('thread')).rejects.toThrow('database slow');
    expect(onFailure).toHaveBeenCalledWith('thread', failure);
    expect(accumulator.pendingBytes).toBe(0);
    expect(accumulator.hasPending('thread')).toBe(false);
  });

  it('rejects additions over the per-thread byte cap', () => {
    const accumulator = new AgentTranscriptBatchAccumulator(async() => undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, 10);
    expect(accumulator.add('thread', [entry(11)])).toBe(false);
    expect(accumulator.hasPending('thread')).toBe(false);
  });

  it('reports pending while persistence is in flight', async() => {
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve });
    const accumulator = new AgentTranscriptBatchAccumulator(() => blocked);
    accumulator.add('thread', [entry()]);
    const flushing = accumulator.flushThread('thread');
    expect(accumulator.hasPending('thread')).toBe(true);
    release();
    await flushing;
    expect(accumulator.hasPending('thread')).toBe(false);
  });
});
