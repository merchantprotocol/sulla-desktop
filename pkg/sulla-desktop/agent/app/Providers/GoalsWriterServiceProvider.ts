// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { postgresClient } from '../../database/PostgresClient';
import { GoalsExtractionValidator } from '../../memory/goalsWriter/GoalsExtraction';
import type { GoalsExtractionApplier } from '../../memory/goalsWriter/GoalsExtractionApplier';
import { NoopGoalsExtractionApplier } from '../../memory/goalsWriter/GoalsExtractionApplier';
import { GoalsMaterialRepository } from '../../memory/goalsWriter/GoalsMaterialRepository';
import { GoalsWriter } from '../../memory/goalsWriter/GoalsWriter';
import { GoalsWriterBookmarkRepository } from '../../memory/goalsWriter/GoalsWriterBookmarkRepository';
import { GoalsWriterInbox } from '../../memory/goalsWriter/GoalsWriterInbox';
import { GoalsWriterInboxRepository } from '../../memory/goalsWriter/GoalsWriterInboxRepository';
import { GoalsWriterPrompt } from '../../memory/goalsWriter/GoalsWriterPrompt';

export interface GoalsWriterServiceProviderDependencies {
  readonly applier?: GoalsExtractionApplier;
  readonly logger?: Pick<Console, 'info' | 'warn'>;
}

/** Owns the independent goals inbox and writer lifecycle; S2b replaces the guarded noop applier. */
export class GoalsWriterServiceProvider {
  private readonly applier: GoalsExtractionApplier;
  private readonly logger: Pick<Console, 'info' | 'warn'>;
  private goalsInbox: GoalsWriterInbox | null = null;
  private writer: GoalsWriter | null = null;
  private started = false;

  constructor(dependencies: GoalsWriterServiceProviderDependencies = {}) {
    this.applier = dependencies.applier ?? new NoopGoalsExtractionApplier();
    this.logger = dependencies.logger ?? console;
  }

  async startWriter(): Promise<void> {
    if (!this.applier.active) return;
    this.started = true;
    await this.inbox().start();
    this.writerInstance().start();
  }

  async notifyFinishedThread(threadId: string): Promise<void> {
    if (!this.started || !this.applier.active) return;
    await this.inbox().notify(threadId);
  }

  async stopWriter(): Promise<void> {
    this.started = false;
    this.writer?.stop();
    this.goalsInbox?.stop();
    await this.writer?.idle();
  }

  private inbox(): GoalsWriterInbox {
    this.goalsInbox ??= new GoalsWriterInbox(
      new GoalsWriterInboxRepository(postgresClient),
      {},
      this.logger,
    );
    return this.goalsInbox;
  }

  private writerInstance(): GoalsWriter {
    this.writer ??= new GoalsWriter(
      this.inbox(),
      new GoalsMaterialRepository(postgresClient),
      new GoalsWriterBookmarkRepository(postgresClient),
      this.applier,
      new GoalsWriterPrompt(),
      new GoalsExtractionValidator(),
      undefined,
      this.logger,
    );
    return this.writer;
  }
}

export const goalsWriterServiceProvider = new GoalsWriterServiceProvider();
