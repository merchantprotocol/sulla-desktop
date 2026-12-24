// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderUsageRecordRepository } from '../../Repositories/ProviderUsageRecordRepository';
import type {
  ProviderUsageBackfillSourceRepository,
  TranscriptUsageEvent,
} from '../../Repositories/ProviderUsageBackfillSourceRepository';
import { CodexCumulativeDelta, type CodexCumulativeCounters } from './CodexCumulativeDelta';
import type { ProviderUsageRow } from './ProviderUsageTypes';
import { ProviderUsageRowFactory } from './ProviderUsageRowFactory';
import { UsageRecordCodec } from './UsageRecordCodec';
import { UsageTurnKey } from './UsageTurnKey';

/** Settings-blob key -> provider id of the retired JSON-array ledger. */
export interface LegacyUsageKey {
  settingKey: string;
  providerId: string;
}

/** Providers whose per-turn usage is in transcripts, and the event type that carries it. */
export interface TranscriptBackedProvider {
  providerId: string;
  eventType: TranscriptUsageEvent['type'];
}

export interface LedgerBackfillReport {
  horizon: string;
  transcriptHorizon: Record<string, string | null>;
  legacyImported: Record<string, number>;
  legacySkippedOverlap: Record<string, number>;
  transcriptInserted: Record<string, number>;
  threadBatches: number;
}

/**
 * One-time import into `provider_usage_records`:
 * (a) the retired settings-blob records as source='legacy_blob', and
 * (b) per-turn Codex/Claude usage from retained transcripts as source='backfill'.
 * For a transcript-backed provider, legacy rows are kept only BEFORE its earliest retained
 * transcript event, so no period is counted from both. Every row dedupes on its key, so the
 * import is idempotent; transcript reads run in bounded thread batches.
 */
export class ProviderUsageLedgerBackfill {
  constructor(
    private readonly source: ProviderUsageBackfillSourceRepository,
    private readonly ledger: ProviderUsageRecordRepository,
    private readonly rows: ProviderUsageRowFactory,
    private readonly codec: UsageRecordCodec,
    private readonly turnKeys: UsageTurnKey,
    private readonly codexDeltas: CodexCumulativeDelta,
    private readonly legacyKeys: readonly LegacyUsageKey[],
    private readonly transcriptProviders: readonly TranscriptBackedProvider[],
    private readonly now: () => Date,
    private readonly retentionDays = 31,
    private readonly threadBatchSize = 25,
  ) {}

  async run(): Promise<LedgerBackfillReport> {
    const horizon = new Date(this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000);
    const report: LedgerBackfillReport = {
      horizon: horizon.toISOString(),
      transcriptHorizon: {},
      legacyImported: {},
      legacySkippedOverlap: {},
      transcriptInserted: {},
      threadBatches: 0,
    };
    const earliest = new Map<string, Date>();
    for (const provider of this.transcriptProviders) {
      const first = await this.source.earliestUsageEvent(provider.providerId, provider.eventType, horizon);
      report.transcriptHorizon[provider.providerId] = first?.toISOString() ?? null;
      if (first) earliest.set(provider.providerId, first);
    }
    await this.importLegacy(horizon, earliest, report);
    await this.importTranscripts(horizon, report);
    return report;
  }

  private async importLegacy(horizon: Date, earliest: ReadonlyMap<string, Date>, report: LedgerBackfillReport): Promise<void> {
    for (const { settingKey, providerId } of this.legacyKeys) {
      const records = this.codec.records(await this.source.legacyBlob(settingKey));
      const cutoff = earliest.get(providerId)?.getTime() ?? Number.POSITIVE_INFINITY;
      const rows: ProviderUsageRow[] = [];
      let skipped = 0;
      records.forEach((record, index) => {
        const ts = Date.parse(record.ts);
        if (!Number.isFinite(ts) || ts < horizon.getTime()) return;
        if (ts >= cutoff) {
          skipped += 1;
          return;
        }
        rows.push(this.rows.create(providerId, record, {
          source: 'legacy_blob',
          dedupeKey: this.turnKeys.legacy(providerId, index, record.ts),
        }));
      });
      report.legacyImported[providerId] = (report.legacyImported[providerId] ?? 0) + await this.ledger.insertMany(rows);
      report.legacySkippedOverlap[providerId] = (report.legacySkippedOverlap[providerId] ?? 0) + skipped;
    }
  }

  private async importTranscripts(horizon: Date, report: LedgerBackfillReport): Promise<void> {
    const wanted = new Map(this.transcriptProviders.map(provider => [provider.providerId, provider.eventType]));
    const threadIds = await this.source.usageThreadIds(horizon);
    for (let start = 0; start < threadIds.length; start += this.threadBatchSize) {
      const events = await this.source.usageEvents(threadIds.slice(start, start + this.threadBatchSize), horizon);
      const rows = this.transcriptRows(events, wanted);
      for (const row of rows) report.transcriptInserted[row.providerId] ??= 0;
      for (const providerId of new Set(rows.map(row => row.providerId))) {
        report.transcriptInserted[providerId] += await this.ledger.insertMany(rows.filter(row => row.providerId === providerId));
      }
      report.threadBatches += 1;
    }
  }

  /** Events arrive ordered by thread, time, id, so a per-batch counter map is complete per session. */
  private transcriptRows(events: readonly TranscriptUsageEvent[], wanted: ReadonlyMap<string, string>): ProviderUsageRow[] {
    const previous = new Map<string, CodexCumulativeCounters>();
    const rows: ProviderUsageRow[] = [];
    for (const event of events) {
      if (!event.usage || !event.provider || wanted.get(event.provider) !== event.type) continue;
      const row = event.type === 'turn.completed'
        ? this.codexRow(event, previous)
        : this.claudeRow(event);
      if (row) rows.push(row);
    }
    return rows;
  }

  private codexRow(event: TranscriptUsageEvent, previous: Map<string, CodexCumulativeCounters>): ProviderUsageRow | null {
    const usage = event.usage ?? {};
    const details = usage.input_tokens_details && typeof usage.input_tokens_details === 'object'
      ? usage.input_tokens_details as Record<string, unknown>
      : {};
    const current: CodexCumulativeCounters = {
      input: this.count(usage.input_tokens),
      cached: this.count(usage.cached_input_tokens ?? details.cached_tokens),
      cacheWrite: this.count(usage.cache_write_input_tokens ?? usage.cache_creation_input_tokens),
      output: this.count(usage.output_tokens),
    };
    const sessionKey = `${ event.threadId }\u0000${ event.cliSessionId ?? '' }`;
    const step = this.codexDeltas.delta(previous.get(sessionKey), current);
    previous.set(sessionKey, current);
    if (this.codexDeltas.isEmpty(step)) return null;
    const dedupeKey = this.turnKeys.codex(event.cliSessionId ?? `thread:${ event.threadId }`, current.input, current.output);
    if (!dedupeKey) return null;
    return this.rows.create(event.provider ?? 'codex', {
      ts: event.ts.toISOString(),
      model: event.eventModel ?? event.model ?? undefined,
      input_tokens: step.input,
      cached_input_tokens: step.cached,
      cache_creation_input_tokens: step.cacheWrite,
      output_tokens: step.output,
      ...this.attribution(event),
    }, { source: 'backfill', dedupeKey, transcriptMessageId: event.id });
  }

  private claudeRow(event: TranscriptUsageEvent): ProviderUsageRow | null {
    const usage = event.usage ?? {};
    const record = {
      ts: event.ts.toISOString(),
      model: event.eventModel ?? event.modelUsageKey ?? event.model ?? undefined,
      input_tokens: this.count(usage.input_tokens),
      cache_read_input_tokens: this.count(usage.cache_read_input_tokens),
      cache_creation_input_tokens: this.count(usage.cache_creation_input_tokens),
      output_tokens: this.count(usage.output_tokens),
    };
    if (record.input_tokens + record.cache_read_input_tokens + record.cache_creation_input_tokens + record.output_tokens <= 0) {
      return null;
    }
    const dedupeKey = this.turnKeys.claude(event.cliSessionId, event.resultUuid) ?? `transcript:${ event.id }`;
    return this.rows.create(event.provider ?? 'claude-code', { ...record, ...this.attribution(event) }, {
      source: 'backfill',
      dedupeKey,
      transcriptMessageId: event.id,
    });
  }

  private attribution(event: TranscriptUsageEvent) {
    return {
      thread_id: event.threadId,
      cli_session_id: event.cliSessionId,
      job_id: event.jobId,
      task_index: event.taskIndex,
      agent_id: event.agentId,
    };
  }

  private count(value: unknown): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
  }
}
