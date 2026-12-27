// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TurnFinishedMemoryNotifier } from '../writerInbox/TurnFinishedMemoryNotifier';
import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type { MemoryWriterInboxBatch, MemoryWriterInboxService } from '../writerInbox/MemoryWriterInboxService';
import type { ClaimedInboxThread } from '../../app/Repositories/MemoryWriterInboxRepository';
import type { DomainWriterMaterialFormatter } from './DomainWriterMaterialFormatter';
import type { DomainWriterSession } from './DomainWriterSession';
import { AlwaysEnabledWriterGate } from './DomainWriterRuntimeAdapters';
import { DomainMemoryWriteLedger } from './DomainMemoryWriteLedger';
import type { DomainMemoryWriteOutcomeSource } from './DomainMemoryWriteLedger';
import { WriterFailureClassifier } from './WriterFailureClassifier';
import type { WriterFailureClassifierPort } from './WriterFailureClassifier';
import type {
  DomainWriterGraphRunner,
  DomainWriterPromptSource,
  DomainWriterRunResult,
  DomainWriterToolSource,
  WriterBookmarkStore,
  WriterEnabledGate,
  WriterLogger,
  WriterMaterialSource,
  WriterTimerPort,
} from './DomainWriterContracts';

export interface DomainMemoryWriterOptions {
  /** Most messages reviewed in one model run; a longer backlog is reviewed in several ranges. */
  maxMessagesPerRange: number;
  /** First retry delay after a failed batch; doubles up to maxBackoffMs. */
  backoffMs: number;
  maxBackoffMs: number;
  /** Optional symmetric jitter fraction (0..0.5) applied to batch retry backoff to avoid lockstep retries across the eight writers. */
  backoffJitterRatio: number;
  /** First delay before a thread with no readable material (or a failed read) is offered again; doubles per attempt. */
  noMaterialBackoffMs: number;
  /** Longest such delay. A new turn on the thread clears the delay. */
  noMaterialMaxBackoffMs: number;
  /** Postpones for no material (since the thread's last notify) after which it is abandoned, logged and counted. */
  noMaterialMaxPostpones: number;
  /** Age since the thread's first notify after which a thread that still has no material is abandoned. */
  noMaterialMaxAgeMs: number;
}

export const DEFAULT_DOMAIN_MEMORY_WRITER_OPTIONS: Readonly<DomainMemoryWriterOptions> = Object.freeze({
  maxMessagesPerRange: 200,
  backoffMs:           30_000,
  maxBackoffMs:        10 * 60_000,
  backoffJitterRatio:  0,
  noMaterialBackoffMs:    60_000,
  noMaterialMaxBackoffMs: 6 * 60 * 60_000,
  noMaterialMaxPostpones: 20,
  noMaterialMaxAgeMs:     7 * 24 * 60 * 60_000,
});

/**
 * What reviewing one thread found:
 * - reviewed: at least one range was read past the bookmark (and reviewed or bookmarked as empty text).
 * - caught_up: the thread has material, all of it already under a bookmark set by an earlier review.
 * - no_material: nothing readable at all yet (no source, or sources with no rows past a zero bookmark).
 * - not_material: a memory-writer thread, never reviewed by design.
 * - disabled: the writer enabled gate turned off mid-thread before completion.
 */
export type ThreadReviewKind = 'reviewed' | 'caught_up' | 'no_material' | 'not_material' | 'disabled';

export interface ThreadReviewOutcome {
  kind: ThreadReviewKind;
  ranges: number;
}

/** Reading a thread's material or bookmarks failed; the thread is postponed and retried, never parked. */
export class WriterMaterialReadError extends Error {
  constructor(readonly threadId: string, readonly step: string, readonly causeName: string) {
    super(`${ DomainMemoryWriter.OWN_ERROR_PREFIX } material read failed (${ step }: ${ causeName }) for ${ threadId }`);
    this.name = 'WriterMaterialReadError';
  }
}

export interface DomainMemoryWriterStats {
  domain: MemoryDomain;
  threadId: string;
  running: boolean;
  batches: number;
  ranges: number;
  resets: number;
  failures: number;
  parked: number;
  /** Threads acked with nothing new because every message was already reviewed by an earlier run. */
  caughtUp: number;
  /** Times a thread with no readable material yet was handed back with backoff instead of acked. */
  awaitingMaterial: number;
  /** Threads given up on after noMaterialMaxPostpones postpones or noMaterialMaxAgeMs with no material (logged as abandoned_no_material). */
  abandonedNoMaterial: number;
  /** Times reading a thread's material or bookmark failed; the thread was handed back with backoff. */
  readFailures: number;
  /** Ranges whose last write attempt was refused; handed back instead of bookmarked. */
  failedWrites: number;
}

/**
 * The one long-lived memory writer of a domain. Shared by every agent and
 * conversation in the app process; never created per conversation.
 *
 * On a wake it claims a batch from the inbox (every thread finished since its
 * last pickup, duplicates merged). For each thread it reads the persisted
 * messages past this domain's bookmark, one range at a time, hands the range
 * to its stateful model session as material, and advances the bookmark only
 * after that run committed its writes. Then it acks the batch. Tab threads
 * are read from conversation_messages; job threads (sub-agent, manager,
 * worker) from their transcript in agent_transcript_messages. A thread whose
 * material was all reviewed earlier is deferred once (new messages may not be
 * persisted yet) and then acked. A thread with no readable material at all,
 * or whose material could not be read, is handed back with a growing delay
 * and logged, until material appears. Postpones never use up the failure
 * budget. A thread that still has no material after noMaterialMaxPostpones
 * postpones or noMaterialMaxAgeMs is abandoned explicitly: logged as
 * abandoned_no_material with its thread id and counted, never silently.
 *
 * Failures stop the rest of the batch and back off: provider/infrastructure
 * outages and any unreached threads behind a failure are returned uncounted
 * with backoff instead of consuming attempts, while thread-scoped failures
 * (no reply, run timeout, refused write, poison-thread errors) consume an
 * attempt, are handed back while attempts remain, and are parked (acked
 * unreviewed, logged) once the inbox says attempts are exhausted so one
 * poison thread can never stall the domain.
 * Already-advanced bookmarks keep a retry from re-reviewing ranges, and the
 * storage duplicate key absorbs a range whose bookmark did not advance.
 * A run whose last domain-memory write was refused counts as a failed thread
 * (the range is not bookmarked), so "completed" in the inbox ack never hides
 * unsaved or unread material.
 *
 * Before every claim the writer checks its enabled gate (always enabled in
 * production; injectable for tests). stop() aborts the model run in flight.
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
  private readonly counters = { batches: 0, ranges: 0, failures: 0, parked: 0, caughtUp: 0, awaitingMaterial: 0, abandonedNoMaterial: 0, readFailures: 0, failedWrites: 0 };

  constructor(
    readonly domain: MemoryDomain,
    private readonly session: DomainWriterSession,
    private readonly systemPrompt: string | DomainWriterPromptSource,
    private readonly tools: readonly string[] | DomainWriterToolSource,
    private readonly inbox: MemoryWriterInboxService,
    private readonly material: WriterMaterialSource,
    private readonly bookmarks: WriterBookmarkStore,
    private readonly graph: DomainWriterGraphRunner,
    private readonly formatter: DomainWriterMaterialFormatter,
    private readonly timers: WriterTimerPort,
    options: Partial<DomainMemoryWriterOptions> = {},
    private readonly logger: WriterLogger = console,
    private readonly now: () => number = Date.now,
    private readonly gate: WriterEnabledGate = new AlwaysEnabledWriterGate(),
    private readonly writes: DomainMemoryWriteOutcomeSource = new DomainMemoryWriteLedger(),
    private readonly failureClassifier: WriterFailureClassifierPort = new WriterFailureClassifier(),
    private readonly random: () => number = Math.random,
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

  /** Abort any in-flight model turn without unsubscribing (e.g. when disabled mid-batch). */
  abortActiveTurn(): void {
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
          this.logger.info(this.event('writer_disabled', { returnedCount: 0 }));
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
   * threads are acked; outage failures and unreached threads behind a failure
   * are returned uncounted with backoff; thread-scoped failures with attempts
   * left (and threads never reached because the writer stopped) are handed
   * back. True when every thread succeeded; false when any failed (the writer
   * then backs off).
   */
  private async processBatch(batch: MemoryWriterInboxBatch): Promise<boolean> {
    this.counters.batches++;
    try {
      const idle: string[] = [];
      const handBack: string[] = [];
      const postponed = new Map<number, string[]>();
      let reviewedThreads = 0;
      let caughtUp = 0;
      let awaiting = 0;
      let abandoned = 0;
      let parked = 0;
      let firstError: unknown = null;
      let disabledMidBatch = false;
      const disabledRemaining: string[] = [];
      // Provider/infrastructure outage failures (and threads left unreviewed
      // behind any failure) return uncounted so an outage never consumes
      // attempts or parks threads. Thread-scoped failures still consume an
      // attempt so a poison thread parks once its attempts are used.
      const returnUncounted: string[] = [];
      for (const thread of batch.threads) {
        if (this.stopped) {
          handBack.push(thread.threadId);
          continue;
        }
        if (disabledMidBatch) {
          disabledRemaining.push(thread.threadId);
          continue;
        }
        if (firstError !== null) {
          // One failed model run stops the batch: the rest wait for the backoff
          // instead of each launching another doomed run right away.
          returnUncounted.push(thread.threadId);
          continue;
        }
        if (!(await this.gate.isEnabled())) {
          disabledMidBatch = true;
          this.activeRun?.abort();
          disabledRemaining.push(thread.threadId);
          continue;
        }
        try {
          const review = await this.reviewThread(thread.threadId);
          if (review.kind === 'disabled') {
            disabledMidBatch = true;
            this.activeRun?.abort();
            disabledRemaining.push(thread.threadId);
          } else if (review.kind === 'reviewed') reviewedThreads++;
          else if (review.kind === 'caught_up' && this.inbox.canDefer(thread)) idle.push(thread.threadId);
          else if (review.kind === 'caught_up') {
            caughtUp++;
            this.counters.caughtUp++;
            this.logger.info(this.event('thread_caught_up', { batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts }));
          } else if (review.kind === 'no_material' && this.shouldAbandon(thread)) {
            // Left claimed, so the ack removes it; never silent: logged with the thread id and counted.
            abandoned++;
            this.counters.abandonedNoMaterial++;
            this.logger.warn(this.event('abandoned_no_material', {
              batchId: batch.batchId, threadId: thread.threadId, postpones: this.postpones(thread), firstNotifiedAt: thread.firstNotifiedAt.toISOString(),
            }));
          } else if (review.kind === 'no_material') {
            // Handed back with a growing delay until its material can be read (or it is abandoned above).
            awaiting++;
            this.counters.awaitingMaterial++;
            const delayMs = this.noMaterialDelay(thread);
            this.postponeLater(postponed, delayMs, thread.threadId);
            this.logger.warn(this.event('thread_awaiting_material', {
              batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, postpones: this.postpones(thread), retryInMs: delayMs,
            }));
          }
        } catch (error) {
          if (this.stopped) {
            handBack.push(thread.threadId);
            continue;
          }
          if (!(await this.gate.isEnabled())) {
            disabledMidBatch = true;
            this.activeRun?.abort();
            disabledRemaining.push(thread.threadId);
            continue;
          }
          if (error instanceof WriterMaterialReadError) {
            // A read failure is not the thread's fault: retry with backoff, never park it.
            this.counters.readFailures++;
            const delayMs = this.noMaterialDelay(thread);
            this.postponeLater(postponed, delayMs, thread.threadId);
            this.logger.warn(this.event('thread_material_read_failed', {
              batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, step: error.step, error: error.causeName, retryInMs: delayMs,
            }));
            continue;
          }
          firstError ??= error;
          if (this.failureClassifier.isOutageError(error)) {
            returnUncounted.push(thread.threadId);
            this.logger.warn(this.event('thread_outage_returned', {
              batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, error: this.errorName(error),
            }));
          } else if (this.inbox.canRetryFailure(thread)) {
            handBack.push(thread.threadId);
            this.logger.warn(this.event('thread_failed_retry', {
              batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, error: this.errorName(error),
            }));
          } else {
            parked++;
            this.counters.parked++;
            this.logger.warn(this.event('thread_parked', {
              batchId: batch.batchId, threadId: thread.threadId, attempts: thread.attempts, error: this.errorName(error),
            }));
          }
        }
      }
      if (handBack.length) await this.inbox.releaseThreads(batch.batchId, handBack);
      if (disabledRemaining.length) {
        await this.inbox.returnUncounted(batch.batchId, disabledRemaining, 0);
        this.logger.info(this.event('writer_disabled', {
          batchId: batch.batchId, returnedCount: disabledRemaining.length,
        }));
      }
      if (returnUncounted.length) await this.inbox.returnUncounted(batch.batchId, returnUncounted, this.nextBackoffMs());
      if (idle.length) await this.inbox.defer(batch.batchId, idle);
      for (const [delayMs, threadIds] of postponed) await this.inbox.postpone(batch.batchId, threadIds, delayMs);
      const acked = await this.inbox.ack(batch.batchId);
      this.logger.info(this.event('batch_done', {
        batchId: batch.batchId, threads: batch.threads.length, reviewed: reviewedThreads, deferred: idle.length,
        caughtUp, awaitingMaterial: awaiting, abandonedNoMaterial: abandoned, parked, handedBack: handBack.length,
        returnedUncounted: returnUncounted.length + disabledRemaining.length, completed: acked.completed, requeued: acked.requeued,
      }));
      if (firstError !== null) {
        this.fail(batch.batchId, firstError);
        return false;
      }
      if (disabledMidBatch) return false;
      if (handBack.length) return false;
      this.consecutiveFailures = 0;
      this.retryAt = 0;
      return true;
    } catch (error) {
      // An inbox call failed: hand back whatever the batch still holds.
      await this.inbox.release(batch.batchId).catch(releaseError => this.logger.warn(this.event('batch_release_failed', {
        batchId: batch.batchId, error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      })));
      this.fail(batch.batchId, error);
      return false;
    }
  }

  /**
   * Review everything past the bookmark in every material source of the
   * thread (its conversations, or its transcript for a job thread).
   * Material and bookmark read failures throw WriterMaterialReadError.
   */
  private async reviewThread(threadId: string): Promise<ThreadReviewOutcome> {
    if (TurnFinishedMemoryNotifier.isMemoryWriterThread(threadId)) {
      this.logger.info(this.event('thread_not_material', { threadId, reason: 'memory_writer_thread' }));
      return { kind: 'not_material', ranges: 0 };
    }
    let ranges = 0;
    let reviewedEarlier = false;
    const conversations = await this.read(threadId, 'sources', () => this.material.conversationsForThread(threadId));
    const empty: Array<{ conversationId: string; source: string; bookmarkSeq: string }> = [];
    for (const conversation of conversations) {
      for (;;) {
        const bookmarkSeq = await this.read(threadId, 'bookmark', () => this.bookmarks.lastReviewedSeq(this.domain, conversation.conversationId));
        const messages = await this.read(threadId, 'messages', () => this.material.messagesAfter(conversation.conversationId, bookmarkSeq, this.options.maxMessagesPerRange));
        if (!messages.length) {
          if (bookmarkSeq !== '0') reviewedEarlier = true;
          if (!ranges) empty.push({ conversationId: conversation.conversationId, source: conversation.source ?? 'conversation', bookmarkSeq });
          break;
        }
        const fitted = this.formatter.fitPrefix(messages, {
          domain: this.domain, threadId, conversationId: conversation.conversationId, agentId: conversation.agentId, bookmarkSeq,
        });
        const page = fitted.messages;
        if (!page.length) break;
        const fromSeq = page[0].seq;
        const toSeq = page[page.length - 1].seq;

        if (fitted.formatted !== null) {
          if (!this.stopped && !(await this.gate.isEnabled())) {
            this.activeRun?.abort();
            return { kind: 'disabled', ranges };
          }
          const writeCursor = this.writes.cursor();
          const result = await this.runModel(fitted.formatted);
          if (!result.completed) throw new Error(`${ DomainMemoryWriter.OWN_ERROR_PREFIX } ${ this.domain } ended without a reply`);
          this.checkWrites(writeCursor, threadId, conversation.conversationId, fromSeq, toSeq);
          // The run is finished, so its writes are committed: only now may the bookmark move.
          await this.advance(conversation.conversationId, bookmarkSeq, toSeq);
          await this.session.afterRun(result);
        } else {
          await this.advance(conversation.conversationId, bookmarkSeq, toSeq);
        }
        ranges++;
        this.counters.ranges++;
        // Only stop paging when every fetched row was consumed AND the fetch
        // itself returned fewer rows than maxMessagesPerRange. If fitPrefix
        // split a large range for byte safety, keep paging from the new bookmark.
        const consumedAllFetched = page.length >= messages.length;
        if (consumedAllFetched && messages.length < this.options.maxMessagesPerRange) break;
      }
    }
    if (ranges) return { kind: 'reviewed', ranges };
    // Visible on purpose: a notified thread with nothing to read is either not persisted yet or already reviewed.
    this.logger.info(this.event(conversations.length ? 'thread_no_new_messages' : 'thread_no_conversation', {
      threadId, reviewedEarlier, conversations: empty.slice(0, 10),
    }));

    return { kind: reviewedEarlier ? 'caught_up' : 'no_material', ranges: 0 };
  }

  /** Runs one material or bookmark read; any failure becomes a WriterMaterialReadError (logged by name, never by content). */
  private async read<T>(threadId: string, step: string, load: () => Promise<T>): Promise<T> {
    try {
      return await load();
    } catch (error) {
      throw new WriterMaterialReadError(threadId, step, error instanceof Error ? error.name : 'unknown error');
    }
  }

  /** Postpones since the thread's last notify (failures are not counted). */
  private postpones(thread: ClaimedInboxThread): number {
    const count = Number(thread.postponeCount ?? 0);

    return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  }

  /** A thread with still no material after noMaterialMaxPostpones postpones, or noMaterialMaxAgeMs since its first notify. */
  private shouldAbandon(thread: ClaimedInboxThread): boolean {
    return this.postpones(thread) >= this.options.noMaterialMaxPostpones
      || this.now() - thread.firstNotifiedAt.getTime() >= this.options.noMaterialMaxAgeMs;
  }

  /** Delay before a thread with no readable material is offered again: doubles per postpone, capped. */
  private noMaterialDelay(thread: ClaimedInboxThread): number {
    const exponent = Math.max(0, Math.min(30, this.postpones(thread)));

    return Math.min(this.options.noMaterialMaxBackoffMs, this.options.noMaterialBackoffMs * 2 ** exponent);
  }

  private postponeLater(postponed: Map<number, string[]>, delayMs: number, threadId: string): void {
    const threadIds = postponed.get(delayMs) ?? [];
    threadIds.push(threadId);
    postponed.set(delayMs, threadIds);
  }

  /**
   * The model's write calls reach the app as separate tool requests, so a
   * refused write does not fail the run. When the last write attempt the run
   * made for this range was refused, the range is not bookmarked: the thread
   * is handed back and reviewed again (identical retried writes dedupe).
   */
  private checkWrites(cursor: number, threadId: string, conversationId: string, fromSeq: string, toSeq: string): void {
    const writes = this.writes.since(cursor, this.domain, conversationId);
    if (!writes.failed) return;
    const fields = {
      threadId, conversationId, fromSeq, toSeq, attempted: writes.attempted, failed: writes.failed, succeeded: writes.succeeded, lastCode: writes.lastCode,
    };
    if (!writes.lastFailed) {
      this.logger.info(this.event('range_write_recovered', fields));
      return;
    }
    this.counters.failedWrites++;
    this.logger.warn(this.event('range_write_failed', fields));
    throw new Error(`${ DomainMemoryWriter.OWN_ERROR_PREFIX } ${ this.domain } left a failed write (${ writes.lastCode ?? 'error' }) in ${ conversationId } ${ fromSeq }..${ toSeq }`);
  }

  private event(event: string, fields: Record<string, unknown>): string {
    return `[MemoryWriter] ${ JSON.stringify({ event, domain: this.domain, ...fields }) }`;
  }

  /** One model run, abortable by stop() or mid-batch disable. The runner enforces the per-run deadline. */
  private async runModel(userMessage: string): Promise<DomainWriterRunResult> {
    const run = new AbortController();
    this.activeRun = run;
    try {
      const systemPrompt = typeof this.systemPrompt === 'string'
        ? this.systemPrompt
        : await this.systemPrompt.promptFor(this.domain);
      const tools = typeof this.tools === 'object' && this.tools !== null && 'allowedTools' in this.tools
        ? await this.tools.allowedTools()
        : this.tools;
      if (run.signal.aborted || this.stopped) {
        throw new Error(`${ DomainMemoryWriter.OWN_ERROR_PREFIX } ${ this.domain } was stopped`);
      }
      return await this.graph.run({
        domain: this.domain, threadId: this.session.threadId, systemPrompt, userMessage, tools, signal: run.signal,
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
      this.logger.warn(this.event('bookmark_not_advanced', { conversationId, expectedSeq, toSeq, stored: result.lastReviewedSeq }));
    }
  }

  /** The backoff the next fail() will set: doubles per consecutive failed batch, capped, with optional jitter. */
  private nextBackoffMs(): number {
    const base = Math.min(this.options.maxBackoffMs, this.options.backoffMs * 2 ** Math.min(30, this.consecutiveFailures));
    const jitter = Number.isFinite(this.options.backoffJitterRatio)
      ? Math.max(0, Math.min(0.5, this.options.backoffJitterRatio))
      : 0;
    if (jitter === 0) return base;
    const sample = Math.max(0, Math.min(1, this.random()));
    const factor = 1 - jitter + sample * jitter * 2;
    return Math.min(this.options.maxBackoffMs, Math.max(0, Math.round(base * factor)));
  }

  private fail(batchId: string | null, error: unknown): void {
    const delay = this.nextBackoffMs();
    this.counters.failures++;
    this.consecutiveFailures++;
    this.retryAt = this.now() + delay;
    this.logger.warn(this.event('batch_failed', {
      batchId, retryInMs: delay, error: this.errorName(error),
    }));
    this.wakePending = true;
  }
}
