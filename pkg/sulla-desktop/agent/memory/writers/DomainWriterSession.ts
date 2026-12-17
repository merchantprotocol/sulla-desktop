// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MemoryDomain } from '../writerInbox/MemoryDomainCatalog';
import type { DomainWriterRunResult, WriterContextUsageProbe, WriterLogger, WriterProviderSessionDropper } from './DomainWriterContracts';

export interface WriterContextBudgetOptions {
  /** Context window of the writer's model, in tokens. */
  contextWindowTokens: number;
  /** Reset once the latest turn's prompt reaches this share of the window (0.7-0.8). */
  resetRatio: number;
}

export const DEFAULT_WRITER_CONTEXT_BUDGET: Readonly<WriterContextBudgetOptions> = Object.freeze({
  contextWindowTokens: 200_000,
  resetRatio:          0.75,
});

export type WriterResetReason = 'context_full' | 'provider_compacted' | 'manual';

/**
 * The stable identity of one domain writer's provider session:
 * memory-writer:<domain>:<bootEpoch>.
 *
 * There is no compaction here. When the context fills up (or the provider
 * compacted on its own), reset() drops the provider session and rotates the
 * bootEpoch. The next run starts a brand-new session whose only inputs are
 * the domain prompt and the material read from the database past the
 * bookmark: no summary, no transcript replay. App start always gets a new
 * bootEpoch, so a previous process's session is never resumed.
 */
export class DomainWriterSession {
  static readonly THREAD_PREFIX = 'memory-writer:';

  private epoch: number;
  private resetCount = 0;
  private readonly budget: WriterContextBudgetOptions;

  constructor(
    readonly domain: MemoryDomain,
    bootEpoch: number,
    private readonly usage: WriterContextUsageProbe,
    private readonly sessions: WriterProviderSessionDropper,
    budget: Partial<WriterContextBudgetOptions> = {},
    private readonly now: () => number = Date.now,
    private readonly logger: WriterLogger = console,
  ) {
    this.epoch = Math.floor(bootEpoch);
    this.budget = { ...DEFAULT_WRITER_CONTEXT_BUDGET, ...budget };
  }

  /** The domain of a memory-writer:<domain>:<epoch> thread id, or null for any other thread. */
  static domainOfThread(threadId: string | null | undefined): string | null {
    const id = String(threadId ?? '').trim();
    if (!id.startsWith(DomainWriterSession.THREAD_PREFIX)) return null;
    const domain = id.slice(DomainWriterSession.THREAD_PREFIX.length).split(':')[0]?.trim();

    return domain || null;
  }

  get threadId(): string {
    return `${ DomainWriterSession.THREAD_PREFIX }${ this.domain }:${ this.epoch }`;
  }

  get resets(): number {
    return this.resetCount;
  }

  get resetThresholdTokens(): number {
    return Math.floor(this.budget.contextWindowTokens * this.budget.resetRatio);
  }

  /** Called after every run: resets when the provider compacted or the latest prompt crossed the threshold. */
  async afterRun(result: DomainWriterRunResult): Promise<WriterResetReason | null> {
    if (result.providerCompacted) {
      await this.reset('provider_compacted');
      return 'provider_compacted';
    }
    const promptTokens = await this.usage.lastPromptTokens(this.threadId).catch(() => null);
    if (promptTokens !== null && promptTokens >= this.resetThresholdTokens) {
      await this.reset('context_full', promptTokens);
      return 'context_full';
    }

    return null;
  }

  /** Drop the provider session and rotate to a new thread id. Nothing from the old session is carried over. */
  async reset(reason: WriterResetReason, promptTokens: number | null = null): Promise<void> {
    const retired = this.threadId;
    this.epoch = Math.max(Math.floor(this.now()), this.epoch + 1);
    this.resetCount++;
    await this.sessions.drop(retired).catch(error => this.logger.warn(`[MemoryWriter] ${ JSON.stringify({
      event:    'provider_session_drop_failed',
      domain:   this.domain,
      threadId: retired,
      error:    error instanceof Error ? error.message : String(error),
    }) }`));
    this.logger.info(`[MemoryWriter] ${ JSON.stringify({
      event: 'session_reset', domain: this.domain, reason, promptTokens, thresholdTokens: this.resetThresholdTokens, retired, threadId: this.threadId,
    }) }`);
  }
}
