// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TurnFinishedMemoryNotifier } from '../writerInbox/TurnFinishedMemoryNotifier';
import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryWriterInboxBatch, MemoryWriterInboxService } from '../writerInbox/MemoryWriterInboxService';
import type { DomainWriterMaterialFormatter } from './DomainWriterMaterialFormatter';
import type { DomainWriterSession } from './DomainWriterSession';
import { MemoryEngineWriterGate } from './DomainWriterRuntimeAdapters';
import type {
  DomainWriterGraphRunner, DomainWriterRunResult, WriterBookmarkStore, WriterEnabledGate, WriterLogger, WriterMaterialSource, WriterTimerPort,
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
  parked: number;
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
 * been persisted yet).
 *
 * Failures are per thread: a thread whose review fails (provider error, no
 * reply, run timeout) is handed back alone and retried after backoff, while
 * every other thread of the batch is still reviewed and acked. A thread that
 * keeps failing is parked (acked unreviewed, logged) once the inbox says it is
 * out of attempts, so one poison thread can never stall the domain.
 * Already-advanced bookmarks keep a retry from re-reviewing ranges, and the
 * storage duplicate key absorbs a range whose bookmark did not advance.
 *
 * Before every claim the writer checks the memoryEngine gate, so flipping the
 * setting to 'v7' stops draining without a restart. stop() aborts the model
 * run in flight.
 */
export class DomainMemoryWriter {
  /** Prefix of the writer's and runner's own error messages, which never carry message content. */
  static readonly OWN_ERROR_PREFIX = 'memory writer run for';

  private readonly options: DomainMemoryWriterOptions;
  private unsubscribe: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private wakePending = false;
  private stopped = true;
  private retryAt = 0;
  private retryTimer: unknown = null;
  private consecutiveFailures = 0;
  private activeRun: AbortController | null = null;
  private readonly counters = { batches: 0, ranges: 0, failures: 0, parked: 0 };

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
    private readonly gate: WriterEnabledGate = new MemoryEngineWriterGate(),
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
    this.activeRun?.abort();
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
        if (!(await this.gate.isEnabled())) {
          this.logger.info('[MemoryWriter] memoryEngine is not multi-domain; skipping drain', { domain: this.domain });
          return;
        }
        if (this.stopped) return;
        const batch = await this.inbox.claimBatch(this.domain);
        if (!batch) return;
        if (!(await this.processBatch(batch))) return;
      }
    } catch (error) {
      this.fail(null, error);
    }
  }

  /**
   * Review every thread of the batch, each on its own. Succeeded and parked
   * threads are acked; failed threads with attempts left (and threads never
   * reached because the writer stopped) are handed back alone. True when every
   * thread succeeded; false when any failed (the writer then backs off).
   */
  private async processBatch(batch: MemoryWriterInboxBatch): Promise<boolean> {
    this.counters.batches++;
    try {
      const idle: string[] = [];
      const handBack: string[] = [];
      let firstError: unknown = null;
      for (const thread of batch.threads) {
        if (this.stopped) {
          handBack.push(thread.threadId);
          continue;
        }
        try {
          const reviewed = await this.reviewThread(thread.threadId);
          if (reviewed === 0 && this.inbox.canDefer(thread)) idle.push(thread.threadId);
        } catch (error) {
          if (this.stopped) {
            handBack.push(thread.threadId);
            continue;
          }
          firstError ??= error;
          if (this.inbox.canRetryFailure(thread)) {
            handBack.push(thread.threadId);
            this.logger.warn('[MemoryWriter] thread review failed; handing it back', {
              domain: this.domain, batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, error: this.errorName(error),
            });
          } else {
            this.counters.parked++;
            this.logger.warn('[MemoryWriter] thread review keeps failing; parking it unreviewed', {
              domain: this.domain, batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, error: this.errorName(error),
            });
          }
        }
      }
      if (handBack.length) await this.inbox.releaseThreads(batch.batchId, handBack);
      if (idle.length) await this.inbox.defer(batch.batchId, idle);
      await this.inbox.ack(batch.batchId);
      if (firstError !== null) {
        this.fail(batch.batchId, firstError);
        return false;
      }
      if (handBack.length) return false;
      this.consecutiveFailures = 0;
      this.retryAt = 0;
      return true;
    } catch (error) {
      // An inbox call failed: hand back whatever the batch still holds.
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
          const result = await this.runModel(userMessage);
          if (!result.completed) throw new Error(`${ DomainMemoryWriter.OWN_ERROR_PREFIX } ${ this.domain } ended without a reply`);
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

  /** One model run, abortable by stop(). The runner enforces the per-run deadline. */
  private async runModel(userMessage: string): Promise<DomainWriterRunResult> {
    const run = new AbortController();
    this.activeRun = run;
    try {
      return await this.graph.run({
        domain: this.domain, threadId: this.session.threadId, systemPrompt: this.systemPrompt, userMessage, tools: this.tools, signal: run.signal,
      });
    } finally {
      if (this.activeRun === run) this.activeRun = null;
    }
  }

  /**
   * Provider errors may echo prompt or message text, so only the writer's own
   * messages (no reply, timeout, stopped) are logged verbatim; anything else
   * is logged by error name.
   */
  private errorName(error: unknown): string {
    if (!(error instanceof Error)) return 'unknown error';

    return error.message.startsWith(DomainMemoryWriter.OWN_ERROR_PREFIX) ? error.message : error.name;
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
      domain: this.domain, batchId, retryInMs: delay, error: this.errorName(error),
    });
    this.wakePending = true;
  }
}
