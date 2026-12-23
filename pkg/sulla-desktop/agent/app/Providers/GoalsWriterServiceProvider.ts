// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { postgresClient } from '../../database/PostgresClient';
import { GoalsPolicy } from '../../goals/GoalsPolicy';
import { GoalsRecordUnavailableError, GoalsWriteConflictError } from '../../goals/GoalsRecordRepository';
import { GoalsExtractionValidator } from '../../memory/goalsWriter/GoalsExtraction';
import type { GoalsExtractionApplier } from '../../memory/goalsWriter/GoalsExtractionApplier';
import { GoalsMaterialRepository } from '../../memory/goalsWriter/GoalsMaterialRepository';
import { GoalsSeedPlanner } from '../../memory/goalsWriter/GoalsSeedPlanner';
import { GoalsSeedRunner } from '../../memory/goalsWriter/GoalsSeedRunner';
import { GoalsWriter } from '../../memory/goalsWriter/GoalsWriter';
import { GoalsWriterBookmarkRepository } from '../../memory/goalsWriter/GoalsWriterBookmarkRepository';
import { GoalsWriterInbox } from '../../memory/goalsWriter/GoalsWriterInbox';
import { GoalsWriterInboxRepository } from '../../memory/goalsWriter/GoalsWriterInboxRepository';
import { GoalsWriterPrompt } from '../../memory/goalsWriter/GoalsWriterPrompt';
import { PolicyGoalsExtractionApplier } from '../../memory/goalsWriter/PolicyGoalsExtractionApplier';

export interface GoalsWriterServiceProviderDependencies {
  readonly applier?: GoalsExtractionApplier;
  readonly policy?: GoalsPolicy;
  readonly seedRunner?: GoalsSeedRunner;
  readonly logger?: Pick<Console, 'info' | 'warn'>;
}

/** Owns the independent goals inbox, one-time policy seed, and writer lifecycle. */
export class GoalsWriterServiceProvider {
  private readonly policy: GoalsPolicy;
  private readonly applier: GoalsExtractionApplier;
  private readonly logger: Pick<Console, 'info' | 'warn'>;
  private readonly configuredSeedRunner?: GoalsSeedRunner;
  private readonly useDefaultSeedRunner: boolean;
  private material: GoalsMaterialRepository | null = null;
  private defaultSeedRunner: GoalsSeedRunner | null = null;
  private goalsInbox: GoalsWriterInbox | null = null;
  private writer: GoalsWriter | null = null;
  private started = false;

  constructor(dependencies: GoalsWriterServiceProviderDependencies = {}) {
    this.logger = dependencies.logger ?? console;
    this.policy = dependencies.policy ?? new GoalsPolicy();
    this.applier = dependencies.applier ?? new PolicyGoalsExtractionApplier(this.policy, this.logger);
    this.configuredSeedRunner = dependencies.seedRunner;
    this.useDefaultSeedRunner = dependencies.applier === undefined;
  }

  async startWriter(): Promise<void> {
    if (!this.applier.active || this.started) return;
    this.started = true;
    const seedRunner = this.configuredSeedRunner ?? (this.useDefaultSeedRunner ? this.defaultSeed() : null);
    if (seedRunner) {
      try {
        await seedRunner.seedIfNeeded();
      } catch (error) {
        this.logger.warn(`[GoalsWriter] ${ JSON.stringify({ event: 'seed_failed', reason: this.failureCode(error) }) }`);
      }
    }
    if (!this.started) return;
    try {
      await this.inbox().start();
      this.writerInstance().start();
    } catch (error) {
      this.started = false;
      throw error;
    }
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
      this.materialRepository(),
      new GoalsWriterBookmarkRepository(postgresClient),
      this.applier,
      new GoalsWriterPrompt(),
      new GoalsExtractionValidator(),
      undefined,
      this.logger,
    );
    return this.writer;
  }

  private materialRepository(): GoalsMaterialRepository {
    this.material ??= new GoalsMaterialRepository(postgresClient);
    return this.material;
  }

  private defaultSeed(): GoalsSeedRunner {
    this.defaultSeedRunner ??= new GoalsSeedRunner(
      this.policy,
      new GoalsSeedPlanner(this.materialRepository()),
      this.writerInstance(),
      this.logger,
    );
    return this.defaultSeedRunner;
  }

  private failureCode(error: unknown): string {
    if (error instanceof GoalsRecordUnavailableError) return 'goals_record_unavailable';
    if (error instanceof GoalsWriteConflictError) return 'goals_write_conflict';
    return error instanceof Error ? error.name : 'seed_failed';
  }
}

export const goalsWriterServiceProvider = new GoalsWriterServiceProvider();
