// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TurnFinishedMemoryNotifier } from '../writerInbox/TurnFinishedMemoryNotifier';
import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryWriterInboxBatch, MemoryWriterInboxService } from '../writerInbox/MemoryWriterInboxService';
import type { DomainWriterMaterialFormatter } from './DomainWriterMaterialFormatter';
import type { DomainWriterSession } from './DomainWriterSession';
import type {
  DomainWriterGraphRunner, WriterBookmarkStore, WriterLogger, WriterMaterialSource, WriterTimerPort,
} from './DomainWriterContracts';

export interface DomainMemoryWriterOptions {
  /** Most messages reviewed in one model run; a longer backlog is reviewed in several ranges. */
  maxMessagesPerRange: number;
  /** First retry delay after a failed batch; doubles up to maxBackoffMs. */
  backoffMs: number;
  maxBackoffMs: number;
}

export const DEFAULT_DOMAIN_MEMORY_WRITER_OPTIONS: Readonly<DomainMemoryWriterOptions> = Object.freeze({
  maxMessagesPerRange: 200,
  backoffMs:           30_000,
  maxBackoffMs:        10 * 60_000,
});

export interface DomainMemoryWriterStats {
  domain: MemoryDomain;
  threadId: string;
  running: boolean;
  batches: number;
  ranges: number;
  resets: number;
  failures: number;
}

/**
 * The one long-lived memory writer of a domain. Shared by every agent and
 * conversation in the app process; never created per conversation.
 *
 * On a wake it claims a batch from the inbox (every thread finished since its
 * last pickup, duplicates merged). For each thread it reads the persisted
 * messages past this domain's bookmark, one range at a time, hands the range
 * to its stateful model session as material, and advances the bookmark only
 * after that run committed its writes. Then it acks the batch. A thread with
 * nothing new past the bookmark is deferred once (its messages may not have
 * been persisted yet). A failed batch is released whole and retried with
 * backoff; already-advanced bookmarks keep the retry from re-reviewing ranges,
 * and the storage duplicate key absorbs a range whose bookmark did not advance.
 */
export class DomainMemoryWriter {
  private readonly options: DomainMemoryWriterOptions;
  private unsubscribe: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private wakePending = false;
  private stopped = true;
  private retryAt = 0;
  private retryTimer: unknown = null;
  private consecutiveFailures = 0;
  private readonly counters = { batches: 0, ranges: 0, failures: 0 };

  constructor(
    readonly domain: MemoryDomain,
    private readonly session: DomainWriterSession,
    private readonly systemPrompt: string,
    private readonly tools: readonly string[],
    private readonly inbox: MemoryWriterInboxService,
    private readonly material: WriterMaterialSource,
    private readonly bookmarks: WriterBookmarkStore,
    private readonly graph: DomainWriterGraphRunner,
    private readonly formatter: DomainWriterMaterialFormatter,
    private readonly timers: WriterTimerPort,
    options: Partial<DomainMemoryWriterOptions> = {},
    private readonly logger: WriterLogger = console,
    private readonly now: () => number = Date.now,
  ) {
    this.options = { ...DEFAULT_DOMAIN_MEMORY_WRITER_OPTIONS, ...options };
  }

  get threadId(): string {
    return this.session.threadId;
  }

  /** Subscribe to this domain's inbox wakes. Idempotent. */
  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.inbox.subscribe(this.domain, () => this.wake());
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.retryTimer !== null) this.timers.clear(this.retryTimer);
    this.retryTimer = null;
  }

  /** Ask the writer to drain its inbox. Coalesces: a wake during a drain runs one more pass afterwards. */
  wake(): void {
    if (this.stopped) return;
    if (this.running) {
      this.wakePending = true;
      return;
    }
    const waitMs = this.retryAt - this.now();
    if (waitMs > 0) {
      this.retryTimer ??= this.timers.set(() => {
        this.retryTimer = null;
        this.wake();
      }, waitMs);
      return;
    }
    this.running = this.drain().finally(() => {
      this.running = null;
      if (this.wakePending && !this.stopped) {
        this.wakePending = false;
        this.wake();
      }
    });
  }

  /** Resolves when the current drain (if any) has finished. */
  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  stats(): DomainMemoryWriterStats {
    return {
      domain: this.domain, threadId: this.threadId, running: this.running !== null, resets: this.session.resets, ...this.counters,
    };
  }

  private async drain(): Promise<void> {
    try {
      for (;;) {
        if (this.stopped) return;
        const batch = await this.inbox.claimBatch(this.domain);
        if (!batch) return;
        if (!(await this.processBatch(batch))) return;
      }
    } catch (error) {
      this.fail(null, error);
    }
  }

  /** True when the batch was acked; false when it failed and was released. */
  private async processBatch(batch: MemoryWriterInboxBatch): Promise<boolean> {
    this.counters.batches++;
    try {
      const idle: string[] = [];
      for (const thread of batch.threads) {
        const reviewed = await this.reviewThread(thread.threadId);
        if (reviewed === 0 && this.inbox.canDefer(thread)) idle.push(thread.threadId);
      }
      if (idle.length) await this.inbox.defer(batch.batchId, idle);
      await this.inbox.ack(batch.batchId);
      this.consecutiveFailures = 0;
      this.retryAt = 0;
      return true;
    } catch (error) {
      await this.inbox.release(batch.batchId).catch(releaseError => this.logger.warn('[MemoryWriter] batch release failed', {
        domain: this.domain, batchId: batch.batchId, error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      }));
      this.fail(batch.batchId, error);
      return false;
    }
  }

  /**
   * Review everything past the bookmark in every conversation of the thread.
   * Returns the number of ranges reviewed; -1 for a thread that is never material.
   */
  private async reviewThread(threadId: string): Promise<number> {
    if (TurnFinishedMemoryNotifier.isMemoryWriterThread(threadId)) return -1;
    let ranges = 0;
    for (const conversation of await this.material.conversationsForThread(threadId)) {
      for (;;) {
        const bookmarkSeq = await this.bookmarks.lastReviewedSeq(this.domain, conversation.conversationId);
        const messages = await this.material.messagesAfter(conversation.conversationId, bookmarkSeq, this.options.maxMessagesPerRange);
        if (!messages.length) break;
        const fromSeq = messages[0].seq;
        const toSeq = messages[messages.length - 1].seq;

        if (!this.formatter.isEmpty(messages)) {
          const userMessage = this.formatter.format(messages, {
            domain: this.domain, threadId, conversationId: conversation.conversationId, agentId: conversation.agentId, bookmarkSeq, fromSeq, toSeq,
          });
          const result = await this.graph.run({
            domain: this.domain, threadId: this.session.threadId, systemPrompt: this.systemPrompt, userMessage, tools: this.tools,
          });
          if (!result.completed) throw new Error(`memory writer run for ${ this.domain } ended without a reply`);
          // The run is finished, so its writes are committed: only now may the bookmark move.
          await this.advance(conversation.conversationId, bookmarkSeq, toSeq);
          await this.session.afterRun(result);
        } else {
          await this.advance(conversation.conversationId, bookmarkSeq, toSeq);
        }
        ranges++;
        this.counters.ranges++;
        if (messages.length < this.options.maxMessagesPerRange) break;
      }
    }

    return ranges;
  }

  private async advance(conversationId: string, expectedSeq: string, toSeq: string): Promise<void> {
    const result = await this.bookmarks.advance({ domain: this.domain, conversationId, expectedSeq, toSeq });
    if (!result.advanced) {
      this.logger.warn('[MemoryWriter] bookmark did not advance', { domain: this.domain, conversationId, expectedSeq, toSeq, stored: result.lastReviewedSeq });
    }
  }

  private fail(batchId: string | null, error: unknown): void {
    this.counters.failures++;
    this.consecutiveFailures++;
    const delay = Math.min(this.options.maxBackoffMs, this.options.backoffMs * 2 ** (this.consecutiveFailures - 1));
    this.retryAt = this.now() + delay;
    this.logger.warn('[MemoryWriter] batch failed; retrying later', {
      domain: this.domain, batchId, retryInMs: delay, error: error instanceof Error ? error.message : String(error),
    });
    this.wakePending = true;
  }
}
