// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTranscriptIngestor, TranscriptDrainSummary, TranscriptLogger } from './AgentTranscriptIngestor';

interface PendingTranscript {
  logFile: string;
  attempts: number;
  generation: number;
}

export class AgentTranscriptWakeupQueue {
  private readonly pending = new Map<string, PendingTranscript>();
  private readonly active = new Set<string>();
  private readonly delayed = new Set<string>();
  private readonly storagePaused = new Set<string>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly generations = new Map<string, number>();
  private debounceMs = 350;
  private maxThreads = 512;
  private maxConcurrency = 4;
  private scheduled: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly ingestor: AgentTranscriptIngestor,
    private readonly logger: TranscriptLogger,
    options: { debounceMs?: number; maxThreads?: number; maxConcurrency?: number } = {},
  ) {
    if (options.debounceMs !== undefined) this.debounceMs = options.debounceMs;
    if (options.maxThreads !== undefined) this.maxThreads = options.maxThreads;
    if (options.maxConcurrency !== undefined) this.maxConcurrency = options.maxConcurrency;
  }

  /** Never propagates to the caller; the file remains the durable outbox. */
  notify(threadId: string, logFile: string): void {
    try {
      if (this.disposed || !threadId || !logFile) return;
      let generation = this.generations.get(threadId) ?? 0;
      if (this.active.has(threadId)) {
        generation += 1;
        this.generations.set(threadId, generation);
      }
      const retry = this.retryTimers.get(threadId);
      const storagePaused = this.storagePaused.has(threadId);
      if (retry && !storagePaused) {
        clearTimeout(retry);
        this.retryTimers.delete(threadId);
      }
      if (!storagePaused) this.delayed.delete(threadId);
      const existing = this.pending.get(threadId);
      if (existing) {
        existing.logFile = logFile;
        existing.generation = generation;
      } else if (this.active.has(threadId) || this.totalThreads() < this.maxThreads) {
        this.pending.set(threadId, { logFile, attempts: 0, generation });
      } else {
        this.logger.warn(`[AgentTranscriptWakeupQueue] Bounded queue full; wake-up dropped, JSONL retained (${ threadId })`);
        return;
      }
      if (!storagePaused) this.schedule(this.debounceMs);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.error(`[AgentTranscriptWakeupQueue] Failed to enqueue transcript wake-up (${ name })`);
    }
  }

  cancel(threadId: string): void {
    this.pending.delete(threadId);
    this.delayed.delete(threadId);
    this.storagePaused.delete(threadId);
    const timer = this.retryTimers.get(threadId);
    if (timer) clearTimeout(timer);
    this.retryTimers.delete(threadId);
    this.generations.set(threadId, (this.generations.get(threadId) ?? 0) + 1);
    if (!this.active.has(threadId)) this.generations.delete(threadId);
    if (this.pending.size === 0 && this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = null;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.delayed.clear();
    this.storagePaused.clear();
    this.pending.clear();
    this.generations.clear();
  }

  private schedule(delayMs: number): void {
    if (this.disposed || this.scheduled) return;
    this.scheduled = setTimeout(() => {
      this.scheduled = null;
      void this.pump();
    }, delayMs);
    (this.scheduled as NodeJS.Timeout).unref?.();
  }

  private async pump(): Promise<void> {
    if (this.disposed) return;
    while (this.active.size < this.maxConcurrency) {
      const next = [...this.pending.entries()].find(([threadId]) => !this.active.has(threadId) && !this.delayed.has(threadId));
      if (!next) break;
      const [threadId, work] = next;
      this.pending.delete(threadId);
      this.active.add(threadId);
      void this.ingest(threadId, work);
    }
  }

  private async ingest(threadId: string, work: PendingTranscript): Promise<void> {
    try {
      const result: TranscriptDrainSummary = await this.ingestor.drainThread(threadId, work.logFile);
      if (result.pausedForDisk || result.pausedForCapacity) {
        if (!this.disposed && (this.pending.has(threadId) || this.isCurrentGeneration(threadId, work.generation))) {
          this.storagePaused.add(threadId);
          this.schedulePausedRetry(threadId, this.pending.get(threadId) ?? work);
        }
      } else if (result.hasMore && !this.disposed && this.isCurrentGeneration(threadId, work.generation)) {
        const alreadyQueued = this.pending.get(threadId);
        if (!alreadyQueued) {
          this.pending.set(threadId, { logFile: work.logFile, attempts: work.attempts, generation: work.generation });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (this.isCurrentGeneration(threadId, work.generation)) this.cancel(threadId);
        return;
      }
      if (this.disposed || !this.isCurrentGeneration(threadId, work.generation)) return;
      const attempts = work.attempts + 1;
      const delayMs = Math.min(30_000, 500 * (2 ** Math.min(attempts, 6)));
      this.logger.warn(`[AgentTranscriptWakeupQueue] Transcript retry scheduled in ${ delayMs }ms (${ threadId })`);
      this.delayed.add(threadId);
      const prior = this.pending.get(threadId);
      if (!prior && this.totalThreads() <= this.maxThreads) {
        this.pending.set(threadId, { logFile: work.logFile, attempts, generation: work.generation });
      } else if (prior) {
        prior.attempts = attempts;
      }
      const timer = setTimeout(() => {
        this.retryTimers.delete(threadId);
        this.delayed.delete(threadId);
        this.schedule(0);
      }, delayMs);
      (timer as NodeJS.Timeout).unref?.();
      this.retryTimers.set(threadId, timer);
    } finally {
      this.active.delete(threadId);
      if (!this.pending.has(threadId) && !this.retryTimers.has(threadId)) this.generations.delete(threadId);
      if (!this.disposed && [...this.pending.keys()].some(id => !this.delayed.has(id))) this.schedule(this.debounceMs);
    }
  }

  private isCurrentGeneration(threadId: string, generation: number): boolean {
    return (this.generations.get(threadId) ?? 0) === generation;
  }

  private schedulePausedRetry(threadId: string, work: PendingTranscript): void {
    if (this.retryTimers.has(threadId)) return;
    if (!this.pending.has(threadId)) {
      this.pending.set(threadId, { logFile: work.logFile, attempts: work.attempts, generation: work.generation });
    }
    this.delayed.add(threadId);
    const timer = setTimeout(() => {
      this.retryTimers.delete(threadId);
      this.delayed.delete(threadId);
      this.storagePaused.delete(threadId);
      this.schedule(0);
    }, 60_000);
    (timer as NodeJS.Timeout).unref?.();
    this.retryTimers.set(threadId, timer);
  }

  private totalThreads(): number {
    let activeWithoutPending = 0;
    for (const threadId of this.active) {
      if (!this.pending.has(threadId)) activeWithoutPending += 1;
    }
    return this.pending.size + activeWithoutPending;
  }
}
