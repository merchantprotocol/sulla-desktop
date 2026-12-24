// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTranscriptSpoolLine } from './AgentTranscriptRecordEncoder';

export interface AgentTranscriptBatchEntry {
  line: AgentTranscriptSpoolLine;
  /** Advances the owning lane's durable prefix only after the database write succeeds. */
  afterPersisted(): void;
}

export interface AgentTranscriptBatchAccumulatorTimers {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

interface ThreadBatch {
  entries: AgentTranscriptBatchEntry[];
  inFlight: AgentTranscriptBatchEntry[];
  timer: ReturnType<typeof setTimeout> | null;
  flushing: Promise<void> | null;
}

/** Batches already-spooled transcript lines per thread before they reach Postgres. */
export class AgentTranscriptBatchAccumulator {
  static readonly flushDelayMs = 250;
  static readonly maxRowsPerBatch = 200;
  private readonly threads = new Map<string, ThreadBatch>();
  private queuedBytes = 0;

  constructor(
    private readonly persist: (threadId: string, entries: readonly AgentTranscriptBatchEntry[]) => Promise<void>,
    private readonly timers: AgentTranscriptBatchAccumulatorTimers = {
      setTimeout: (callback, ms) => setTimeout(callback, ms),
      clearTimeout: timer => clearTimeout(timer),
    },
    private readonly shouldRetry: (threadId: string) => boolean = () => true,
    private readonly onFailure: (threadId: string, error: unknown) => void = () => undefined,
    private readonly onDrained: (threadId: string) => void = () => undefined,
    private readonly flushDelayMs = AgentTranscriptBatchAccumulator.flushDelayMs,
    private readonly maxRowsPerBatch = AgentTranscriptBatchAccumulator.maxRowsPerBatch,
    private readonly retryDelayMs = 500,
    private readonly maxBufferedBytesPerThread = 2 * 1024 * 1024,
    private readonly onDeferred: (threadId: string) => void = () => undefined,
  ) {}

  add(threadId: string, entries: readonly AgentTranscriptBatchEntry[]): boolean {
    if (entries.length === 0) return true;
    const current = this.threads.get(threadId);
    const currentBytes = current
      ? [...current.entries, ...current.inFlight].reduce((sum, entry) => sum + entry.line.bytes, 0)
      : 0;
    const addedBytes = entries.reduce((sum, entry) => sum + entry.line.bytes, 0);
    if (currentBytes + addedBytes > this.maxBufferedBytesPerThread) return false;
    const batch = this.threadBatch(threadId);
    batch.entries.push(...entries);
    this.queuedBytes += addedBytes;
    if (batch.entries.length >= this.maxRowsPerBatch) {
      this.clearTimer(batch);
      void this.flushThread(threadId).catch(() => undefined);
      return true;
    }
    this.schedule(threadId, batch, this.flushDelayMs);
    return true;
  }

  async flushThread(threadId: string): Promise<void> {
    const batch = this.threads.get(threadId);
    if (!batch) return;
    this.clearTimer(batch);
    if (batch.flushing) {
      await batch.flushing;
      if (batch.entries.length > 0) await this.flushThread(threadId);
      return;
    }

    const flushing = this.drain(threadId, batch);
    batch.flushing = flushing;
    try {
      await flushing;
    } finally {
      if (batch.flushing === flushing) batch.flushing = null;
      if (batch.entries.length === 0 && batch.inFlight.length === 0 && !batch.timer && !batch.flushing) {
        this.threads.delete(threadId);
        this.onDrained(threadId);
      }
      else if (batch.entries.length > 0 && !batch.timer && this.shouldRetry(threadId)) {
        this.schedule(threadId, batch, this.retryDelayMs);
      }
      else if (batch.entries.length > 0 && !batch.timer) {
        // The writer owns database-down probing; do not strand rows that were
        // appended while this flush was already in flight.
        this.onDeferred(threadId);
      }
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.threads.keys()].map(threadId => this.flushThread(threadId)));
  }

  threadIds(): string[] {
    return [...this.threads.keys()];
  }

  hasPending(threadId: string): boolean {
    const batch = this.threads.get(threadId);
    return Boolean(batch && (batch.entries.length > 0 || batch.inFlight.length > 0 || batch.flushing));
  }

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  dispose(): void {
    for (const batch of this.threads.values()) this.clearTimer(batch);
  }

  private async drain(threadId: string, batch: ThreadBatch): Promise<void> {
    while (batch.entries.length > 0) {
      const entries = batch.entries.splice(0, this.maxRowsPerBatch);
      batch.inFlight = entries;
      const bytes = entries.reduce((sum, entry) => sum + entry.line.bytes, 0);
      try {
        await this.persist(threadId, entries);
        for (const entry of entries) entry.afterPersisted();
        this.queuedBytes -= bytes;
        batch.inFlight = [];
      } catch (error) {
        const discardedBytes = [...batch.inFlight, ...batch.entries].reduce((sum, entry) => sum + entry.line.bytes, 0);
        this.queuedBytes = Math.max(0, this.queuedBytes - discardedBytes);
        batch.inFlight = [];
        batch.entries = [];
        this.onFailure(threadId, error);
        throw error;
      }
    }
  }

  private threadBatch(threadId: string): ThreadBatch {
    let batch = this.threads.get(threadId);
    if (!batch) {
      batch = { entries: [], inFlight: [], timer: null, flushing: null };
      this.threads.set(threadId, batch);
    }
    return batch;
  }

  private schedule(threadId: string, batch: ThreadBatch, delayMs: number): void {
    if (batch.timer || batch.flushing || batch.entries.length === 0) return;
    batch.timer = this.timers.setTimeout(() => {
      batch.timer = null;
      void this.flushThread(threadId).catch(() => undefined);
    }, delayMs);
    (batch.timer as { unref?: () => void }).unref?.();
  }

  private clearTimer(batch: ThreadBatch): void {
    if (!batch.timer) return;
    this.timers.clearTimeout(batch.timer);
    batch.timer = null;
  }
}
