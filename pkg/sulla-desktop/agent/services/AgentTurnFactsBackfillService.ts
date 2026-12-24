// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import type { AgentTurnFactsRepository } from '../database/models/AgentTurnFactsRepository';
import type { TranscriptLogger } from './AgentTranscriptJobTaskLookup';

export interface TurnFactsTransactionRunner {
  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T>;
}

export interface TurnFactsBackfillPacer {
  pause(ms: number): Promise<void>;
}

export interface AgentTurnFactsBackfillResult {
  batches: number;
  turns: number;
  completed: boolean;
}

/**
 * One-time, bounded, resumable backfill of agent_turn_facts for transcript
 * rows written before turn facts were recorded live (the last 8 days; the
 * transcript itself keeps at most 7).
 *
 * It walks transcript ids upward in fixed id ranges (default 5,000 ids), one
 * short transaction per range, with the same classifier and empty-turn rules
 * the live writer uses. Progress is saved after every range, so a restart
 * resumes where it stopped. Inserts are idempotent on turn_key, so overlap
 * with live recording or a re-run never double counts.
 */
export class AgentTurnFactsBackfillService {
  static readonly defaultLookbackDays = 8;
  static readonly defaultBatchIds = 5_000;
  static readonly defaultPauseMs = 25;

  private running: Promise<AgentTurnFactsBackfillResult> | null = null;

  constructor(
    private readonly database: TurnFactsTransactionRunner,
    private readonly turnFacts: AgentTurnFactsRepository,
    private readonly logger: TranscriptLogger,
    private readonly clock: { now(): Date } = { now: () => new Date() },
    private readonly pacer: TurnFactsBackfillPacer = { pause: ms => new Promise(resolve => setTimeout(resolve, ms)) },
    private readonly options: { lookbackDays?: number; batchIds?: number; pauseMs?: number; maxBatches?: number } = {},
  ) {}

  /** Runs (or joins) the backfill until it reaches its ceiling or `maxBatches` ranges. */
  run(): Promise<AgentTurnFactsBackfillResult> {
    this.running ??= this.runOnce().finally(() => { this.running = null });
    return this.running;
  }

  private async runOnce(): Promise<AgentTurnFactsBackfillResult> {
    const lookbackDays = this.options.lookbackDays ?? AgentTurnFactsBackfillService.defaultLookbackDays;
    const batchIds = BigInt(Math.max(1, Math.floor(this.options.batchIds ?? AgentTurnFactsBackfillService.defaultBatchIds)));
    const pauseMs = this.options.pauseMs ?? AgentTurnFactsBackfillService.defaultPauseMs;
    const maxBatches = this.options.maxBatches ?? Number.POSITIVE_INFINITY;
    const since = new Date(this.clock.now().getTime() - lookbackDays * 86_400_000);

    const state = await this.database.transaction(client => this.turnFacts.ensureBackfillState(client, since));
    if (state.completed) return { batches: 0, turns: 0, completed: true };

    const ceiling = BigInt(state.ceilingId);
    let cursor = BigInt(state.cursorId);
    let batches = 0;
    let turns = 0;
    while (cursor < ceiling && batches < maxBatches) {
      const from = cursor;
      const to = from + batchIds < ceiling ? from + batchIds : ceiling;
      const added = await this.database.transaction(async(client) => {
        const ids = await this.turnFacts.terminalIdsInRange(client, from.toString(), to.toString(), since);
        const recorded = await this.turnFacts.recordForRowIds(client, ids, 'backfill');
        await this.turnFacts.advanceBackfill(client, to.toString(), recorded);
        return recorded;
      });
      cursor = to;
      batches += 1;
      turns += added;
      if (cursor < ceiling && pauseMs > 0) await this.pacer.pause(pauseMs);
    }
    const completed = cursor >= ceiling;
    if (completed) this.logger.info?.(`[AgentTurnFactsBackfill] Backfill complete: ${ state.turns + turns } turns recorded`);
    return { batches, turns, completed };
  }
}
