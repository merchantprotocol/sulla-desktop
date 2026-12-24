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

export interface LegacyImportReport {
  transcriptHorizon: Record<string, string | null>;
  legacyImported: Record<string, number>;
  legacySkippedOverlap: Record<string, number>;
  inserted: number;
}

export interface ThreadBatchReport {
  transcriptInserted: Record<string, number>;
  inserted: number;
}

/**
 * The import steps behind ProviderUsageLedgerBackfillService, which owns ordering,
 * progress and retries:
 * (a) the retired settings-blob records as source='legacy_blob', and
 * (b) per-turn Codex/Claude usage from retained transcripts as source='backfill',
 *     one bounded batch of whole threads at a time.
 * For a transcript-backed provider, legacy rows are kept only BEFORE its earliest retained
 * transcript event, so no period is counted from both. Every row dedupes on its key, so
 * each step is idempotent and safe to re-run after a crash.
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
  ) {}

  /** Imports the settings-blob ledgers newer than `horizon`, minus periods the transcripts cover. */
  async importLegacy(horizon: Date): Promise<LegacyImportReport> {
    const report: LegacyImportReport = { transcriptHorizon: {}, legacyImported: {}, legacySkippedOverlap: {}, inserted: 0 };
    const earliest = new Map<string, Date>();
    for (const provider of this.transcriptProviders) {
      const first = await this.source.earliestUsageEvent(provider.providerId, provider.eventType, horizon);
      report.transcriptHorizon[provider.providerId] = first?.toISOString() ?? null;
      if (first) earliest.set(provider.providerId, first);
    }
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
      const inserted = await this.ledger.insertMany(rows);
      report.legacyImported[providerId] = (report.legacyImported[providerId] ?? 0) + inserted;
      report.legacySkippedOverlap[providerId] = (report.legacySkippedOverlap[providerId] ?? 0) + skipped;
      report.inserted += inserted;
    }
    return report;
  }

  /** The next `limit` thread ids with retained usage, ascending, strictly after `afterThreadId`. */
  nextThreadBatch(horizon: Date, afterThreadId: string | null, limit: number): Promise<string[]> {
    return this.source.usageThreadIds(horizon, afterThreadId, limit);
  }

  /**
   * Imports every retained usage event of these threads. A batch always holds whole
   * threads, and a Codex session key includes its thread, so each session's cumulative
   * counters are diffed from its own first retained sample inside one call.
   */
  async importThreadBatch(threadIds: readonly string[], horizon: Date): Promise<ThreadBatchReport> {
    const report: ThreadBatchReport = { transcriptInserted: {}, inserted: 0 };
    if (threadIds.length === 0) return report;
    const wanted = new Map(this.transcriptProviders.map(provider => [provider.providerId, provider.eventType]));
    const rows = this.transcriptRows(await this.source.usageEvents(threadIds, horizon), wanted);
    for (const providerId of new Set(rows.map(row => row.providerId))) {
      const inserted = await this.ledger.insertMany(rows.filter(row => row.providerId === providerId));
      report.transcriptInserted[providerId] = inserted;
      report.inserted += inserted;
    }
    return report;
  }

  /** Events arrive ordered by thread, time, id, and batches hold whole threads, so a per-batch baseline map is complete per session. */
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
    const baseline = previous.get(sessionKey);
    previous.set(sessionKey, current);
    // Codex reports session-cumulative counters. The first retained sample of a session
    // has no trusted baseline (earlier turns may be trimmed or predate the ledger), so it
    // only seeds the baseline; charging it would book the whole session total as one turn.
    // Same rule as live CodexUsageAccounting.consume().
    if (!baseline) return null;
    const step = this.codexDeltas.delta(baseline, current);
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
