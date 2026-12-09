// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTranscriptIngestor, TranscriptDrainSummary, TranscriptLogger } from './AgentTranscriptIngestor';

interface PendingTranscript {
  logFile: string;
  attempts: number;
}

export class AgentTranscriptWakeupQueue {
  private readonly pending = new Map<string, PendingTranscript>();
  private readonly active = new Set<string>();
  private readonly delayed = new Set<string>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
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
      const retry = this.retryTimers.get(threadId);
      if (retry) {
        clearTimeout(retry);
        this.retryTimers.delete(threadId);
      }
      this.delayed.delete(threadId);
      const existing = this.pending.get(threadId);
      if (existing) {
        existing.logFile = logFile;
      } else if (this.active.has(threadId) || this.totalThreads() < this.maxThreads) {
        this.pending.set(threadId, { logFile, attempts: 0 });
      } else {
        this.logger.warn(`[AgentTranscriptWakeupQueue] Bounded queue full; wake-up dropped, JSONL retained (${ threadId })`);
        return;
      }
      this.schedule(this.debounceMs);
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      this.logger.error(`[AgentTranscriptWakeupQueue] Failed to enqueue transcript wake-up (${ name })`);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.scheduled) clearTimeout(this.scheduled);
    this.scheduled = null;
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    this.delayed.clear();
    this.pending.clear();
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
      if (result.hasMore && !this.disposed) {
        const alreadyQueued = this.pending.get(threadId);
        this.pending.set(threadId, { logFile: alreadyQueued?.logFile ?? work.logFile, attempts: work.attempts });
      }
    } catch {
      if (this.disposed) return;
      const attempts = work.attempts + 1;
      const delayMs = Math.min(30_000, 500 * (2 ** Math.min(attempts, 6)));
      this.logger.warn(`[AgentTranscriptWakeupQueue] Transcript retry scheduled in ${ delayMs }ms (${ threadId })`);
      this.delayed.add(threadId);
      const prior = this.pending.get(threadId);
      if (!prior && this.totalThreads() <= this.maxThreads) {
        this.pending.set(threadId, { logFile: work.logFile, attempts });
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
      if (!this.disposed && this.pending.size > 0) this.schedule(this.debounceMs);
    }
  }

  private totalThreads(): number {
    let activeWithoutPending = 0;
    for (const threadId of this.active) {
      if (!this.pending.has(threadId)) activeWithoutPending += 1;
    }
    return this.pending.size + activeWithoutPending;
  }
}
