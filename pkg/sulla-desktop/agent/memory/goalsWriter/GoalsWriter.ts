// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GoalsWriterInbox } from './GoalsWriterInbox';
import type { GoalsMaterialMessage, GoalsMaterialRepository } from './GoalsMaterialRepository';
import type { GoalsWriterBookmarkRepository } from './GoalsWriterBookmarkRepository';
import type {
  GoalsExtractionApplyResult,
  GoalsExtractionApplier,
} from './GoalsExtractionApplier';
import {
  GoalsExtractionValidationError,
  GoalsExtractionValidator,
  type GoalsExtractionValidationResult,
} from './GoalsExtraction';
import { GoalsWriterGraphRunner } from './GoalsWriterGraphRunner';
import { GoalsWriterPrompt } from './GoalsWriterPrompt';

export interface GoalsWriterLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface GoalsWriterReviewResult {
  readonly conversationId: string;
  readonly fromSeq: string;
  readonly toSeq: string;
  readonly extraction: GoalsExtractionValidationResult;
  readonly application: GoalsExtractionApplyResult;
  readonly bookmarkAdvanced: boolean;
}

/** Dedicated single-flight goals lane; only successful applier commits advance its bookmark. */
export class GoalsWriter {
  static readonly MAX_MESSAGES_PER_BATCH = 100;
  static readonly FIRST_RETRY_MS = 30_000;
  static readonly MAX_RETRY_MS = 10 * 60_000;

  private stopped = true;
  private running: Promise<void> | null = null;
  private wakePending = false;
  private unsubscribe: (() => void) | null = null;
  private activeAbort: AbortController | null = null;
  private consecutiveFailures = 0;

  constructor(
    private readonly inbox: GoalsWriterInbox,
    private readonly material: GoalsMaterialRepository,
    private readonly bookmarks: GoalsWriterBookmarkRepository,
    private readonly applier: GoalsExtractionApplier,
    private readonly prompt = new GoalsWriterPrompt(),
    private readonly validator = new GoalsExtractionValidator(),
    private readonly graph = new GoalsWriterGraphRunner(),
    private readonly logger: GoalsWriterLogger = console,
  ) {}

  get enabled(): boolean {
    return this.applier.active;
  }

  start(): void {
    if (!this.enabled) return;
    this.stopped = false;
    this.unsubscribe ??= this.inbox.subscribe(() => this.wake());
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.activeAbort?.abort();
  }

  wake(): void {
    if (this.stopped) return;
    if (this.running) {
      this.wakePending = true;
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

  idle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Runs one bounded batch and returns validated items without exposing them in logs. */
  async reviewConversation(conversationId: string, signal?: AbortSignal): Promise<GoalsWriterReviewResult | null> {
    const fromSeq = await this.bookmarks.lastReviewedSeq(conversationId);
    const messages = await this.material.messagesAfter(conversationId, fromSeq, GoalsWriter.MAX_MESSAGES_PER_BATCH);
    if (messages.length === 0) return null;
    const toSeq = messages[messages.length - 1].seq;
    let rawExtraction: unknown;
    const responseHandler = (response: string): void => { rawExtraction = response };
    const writerThreadId = `goals-writer:${ conversationId }`;

    await this.graph.run({
      threadId: writerThreadId,
      systemPrompt: this.prompt.systemPrompt(),
      userMessage: this.prompt.userMessage(messages),
      responseHandler,
    }, signal);

    const extraction = this.validator.validate(rawExtraction, messages);
    const application = await this.applier.apply(extraction.items, {
      writerThreadId,
      conversationId,
      fromSeq,
      toSeq,
    });
    if (!application.ok) throw new GoalsWriterRunError('applier_refused');

    const advance = await this.bookmarks.advance(conversationId, fromSeq, toSeq);
    if (!advance.advanced && BigInt(advance.lastReviewedSeq) < BigInt(toSeq)) throw new GoalsWriterRunError('bookmark_compare_and_set_lost');
    this.logger.info(`[GoalsWriter] ${ JSON.stringify({
      event: 'batch_applied',
      conversationId,
      fromSeq,
      toSeq,
      sourceCount: messages.length,
      extractedCount: extraction.items.length,
      rejectedCount: extraction.rejected.length + application.rejected.length,
      appliedCount: application.appliedIds.length,
      bookmarkRevision: advance.lastReviewedSeq,
    }) }`);

    return { conversationId, fromSeq, toSeq, extraction, application, bookmarkAdvanced: advance.advanced };
  }

  private async drain(): Promise<void> {
    while (!this.stopped) {
      let claimed: Awaited<ReturnType<GoalsWriterInbox['claimNext']>> = null;
      try {
        claimed = await this.inbox.claimNext();
        if (!claimed) {
          await this.inbox.armNextEligible();
          return;
        }
        this.activeAbort = new AbortController();
        await this.reviewConversation(claimed.conversationId, this.activeAbort.signal);
        await this.inbox.complete(claimed.batchId);
        this.consecutiveFailures = 0;
      } catch (error) {
        this.consecutiveFailures++;
        if (claimed) {
          const delayMs = Math.min(GoalsWriter.MAX_RETRY_MS, GoalsWriter.FIRST_RETRY_MS * (2 ** Math.min(8, this.consecutiveFailures - 1)));
          await this.inbox.release(claimed.batchId, delayMs).catch(() => false);
          this.logger.warn(`[GoalsWriter] ${ JSON.stringify({
            event: 'batch_failed',
            conversationId: claimed.conversationId,
            attempts: claimed.attempts,
            failureCode: this.failureCode(error),
          }) }`);
        } else {
          this.logger.warn(`[GoalsWriter] ${ JSON.stringify({ event: 'claim_failed' }) }`);
          await new Promise(resolve => setTimeout(resolve, Math.min(GoalsWriter.MAX_RETRY_MS, GoalsWriter.FIRST_RETRY_MS * this.consecutiveFailures)));
        }
        return;
      } finally {
        this.activeAbort = null;
      }
    }
  }

  private failureCode(error: unknown): string {
    if (error instanceof GoalsExtractionValidationError) return error.code;
    return error instanceof GoalsWriterRunError ? error.code : 'writer_run_failed';
  }
}

class GoalsWriterRunError extends Error {
  constructor(readonly code: 'applier_refused' | 'bookmark_compare_and_set_lost') {
    super(code);
    this.name = 'GoalsWriterRunError';
  }
}
