// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CleanupLedger } from './CleanupLedger';
import type { PerfLogTurnSource, TurnTimingRecord } from './PerfLogTurnSource';
import type { HarnessClock } from './SampleStats';
import type { SullaCliClient } from './SullaCliClient';

export type ReferenceKind = 'delegated' | 'chat';

export interface FirstTokenSample {
  surface:            string;
  jobId:              string | null;
  /** The verdict metric: turn start to the first visible streamed text (TurnTiming.markFirstVisibleText). */
  firstVisibleTextMs: number;
  queueWaitMs:        number | null;
  preModelMs:         number | null;
  /** First provider request: request sent to first text (or first byte), i.e. the model+bridge share. */
  modelFirstTokenMs:  number | null;
  provider:           string;
  model:              string | null;
}

/**
 * One reference "chat" turn whose first-token latency is read from the
 * existing `[TurnTiming]` perf.log record; nothing new is instrumented.
 *
 * - `delegated` (default, unattended): a hidden reference job with a fixed
 *   one-word prompt, matched to its record by jobId.
 * - `chat`: the real chat surface (BackendGraphWebSocketService); there is no
 *   CLI that sends a chat message, so the harness asks the human to send one
 *   and takes the next `surface: "chat"` record.
 */
export class ReferenceChatProbe {
  constructor(
    private readonly kind: ReferenceKind,
    private readonly cli: SullaCliClient,
    private readonly perfLog: PerfLogTurnSource,
    private readonly ledger: CleanupLedger,
    private readonly clock: HarnessClock,
    private readonly agentId: string,
    private readonly taskExtra: Record<string, unknown>,
    private readonly log: (line: string) => void,
    private readonly timeoutMs = 10 * 60_000,
  ) {}

  async sample(label: string): Promise<FirstTokenSample> {
    this.perfLog.markEnd();
    return this.kind === 'chat' ? this.chatSample(label) : this.delegatedSample(label);
  }

  private async delegatedSample(label: string): Promise<FirstTokenSample> {
    const jobId = await this.cli.spawnHidden([{
      ...this.taskExtra,
      agentId:    this.agentId,
      label:      `acceptance reference ${ label }`,
      visibility: 'hidden',
      contract:   { name: 'result', description: 'Reference reply' },
      prompt:     'This is a latency reference turn. First write the single word: pong. Then call sulla agents/return_result with status "completed" and summary "pong". Do nothing else.',
    }]);
    const cleanupId = this.ledger.add(`stop reference job ${ jobId }`, () => this.cli.stop(jobId));
    try {
      // The delegated TurnTiming record is written when the task finishes.
      const record = await this.waitFor(turn => turn.jobId === jobId && turn.surface === 'delegated');
      return this.toSample(record);
    } finally {
      await this.ledger.runOne(cleanupId);
    }
  }

  private async chatSample(label: string): Promise<FirstTokenSample> {
    const since = this.clock.epochNow();
    this.log(`[acceptance] ${ label }: send the reference message "ping" in any Sulla chat now (waiting up to ${ Math.round(this.timeoutMs / 60_000) } min)`);
    return this.toSample(await this.waitFor(turn => turn.surface === 'chat' && turn.startedAtMs >= since));
  }

  private async waitFor(match: (turn: TurnTimingRecord) => boolean): Promise<TurnTimingRecord> {
    const started = this.clock.now();
    while (this.clock.now() - started < this.timeoutMs) {
      const found = this.perfLog.readNew().find(match);
      if (found) return found;
      await this.clock.pause(1_000);
    }
    throw new Error(`No matching [TurnTiming] record in ${ this.perfLog.filePath } within ${ Math.round(this.timeoutMs / 1000) } s`);
  }

  private toSample(record: TurnTimingRecord): FirstTokenSample {
    if (record.firstVisibleTextMs === null) throw new Error(`Turn ${ record.runId } (${ record.outcome }) recorded no visible text, so it has no first-token time`);
    const first = record.providerRequests[0];
    const firstToken = first ? first.firstTextMs ?? first.firstByteMs : null;
    return {
      surface:            record.surface,
      jobId:              record.jobId,
      firstVisibleTextMs: record.firstVisibleTextMs,
      queueWaitMs:        record.queueWaitMs,
      preModelMs:         record.preModelMs,
      modelFirstTokenMs:  first && firstToken !== null ? Math.max(0, firstToken - first.startMs) : null,
      provider:           record.provider,
      model:              record.model,
    };
  }
}
