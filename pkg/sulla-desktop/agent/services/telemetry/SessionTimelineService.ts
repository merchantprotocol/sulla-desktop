// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  SessionTelemetryRepository,
  type ChatTelemetryRow,
  type CliToolTelemetryRow,
  type JobLifecycleTelemetryRow,
  type TelemetryQueryBatchResult,
  type TranscriptTelemetryRow,
} from '../../database/models/SessionTelemetryRepository';
import { SessionTimelineNormalizer } from './SessionTimelineNormalizer';
import { TelemetryCursorCodec } from './TelemetryCursorCodec';
import type {
  SessionTimelineEntry,
  SessionTimelineReport,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryTimelineCursor,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

export interface SessionTimelineServiceOptions {
  readonly defaultLimit: number;
  readonly maxLimit: number;
  readonly defaultOutputLimit: number;
  readonly maxPreviewBytes: number;
  readonly defaultRowCap: number;
  readonly statementTimeoutMs: number;
}

export const DEFAULT_SESSION_TIMELINE_OPTIONS: SessionTimelineServiceOptions = Object.freeze({
  defaultLimit:       50,
  maxLimit:           500,
  defaultOutputLimit: 16_384,
  maxPreviewBytes:    512,
  defaultRowCap:      2_000,
  statementTimeoutMs: 5_000,
});

export interface SessionTimelineReadOptions {
  readonly limit?: number;
  readonly afterCursor?: TelemetryTimelineCursor | null;
  readonly includeInputs?: boolean;
  readonly includeOutputs?: boolean;
  readonly outputLimit?: number;
  readonly rowCap?: number;
  readonly timeoutMs?: number;
}

/**
 * Reads chronologically ordered, metadata-only paginated timeline pages over a
 * resolved `TelemetryBoundary` (`live` or `frozen_scope`).
 *
 * Enforces MF-4 (5-part total-order cursor `(eventAtMs, sourceRank, primarySeq,
 * tieId, subIndex)`, fixed inclusive `through` cutoff, zero duplicates, zero
 * post-cutoff leaks, metadata-only defaults with opt-in `Utf8ByteTruncator`
 * previews capped at `Math.min(outputLimit, 512)`), MF-1 bounded index scans,
 * and MF-3 crypto-wallet seals.
 */
export class SessionTimelineService {
  constructor(
    private readonly repository: SessionTelemetryRepository = new SessionTelemetryRepository(),
    private readonly normalizer: SessionTimelineNormalizer = new SessionTimelineNormalizer(),
    private readonly cursorCodec: TelemetryCursorCodec = new TelemetryCursorCodec(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly defaults: SessionTimelineServiceOptions = DEFAULT_SESSION_TIMELINE_OPTIONS,
  ) {}

  /**
   * Returns one chronological ascending page of `SessionTimelineEntry` items
   * strictly `<= boundary.through` (and `> afterCursor` when provided).
   */
  async readTimeline(
    boundary: TelemetryBoundary,
    options: SessionTimelineReadOptions = {},
  ): Promise<SessionTimelineReport> {
    const limit = this.clampRange(options.limit, 1, this.defaults.maxLimit, this.defaults.defaultLimit);
    const afterCursor = options.afterCursor ?? null;
    const includeInputs = options.includeInputs === true;
    const includeOutputs = options.includeOutputs === true;
    const outputLimit = this.clampPositiveInt(options.outputLimit, this.defaults.defaultOutputLimit);
    const previewByteBudget = Math.min(outputLimit, this.defaults.maxPreviewBytes);
    const sqlPreviewChars = includeInputs || includeOutputs ? Math.min(previewByteBudget * 2, 1_024) : 0;
    const rowCap = this.clampPositiveInt(options.rowCap ?? boundary.coverage.rowCap, this.defaults.defaultRowCap);
    const timeoutMs = this.clampPositiveInt(options.timeoutMs, this.defaults.statementTimeoutMs);
    const walletPattern = this.walletGuard.originPatternSource();
    const coverage = this.cloneCoverage(boundary.coverage, rowCap);

    const { transcriptAfterFloorIso, transcriptAfterMinId, chatAfterFloorIso } = this.computeLowerBounds(afterCursor);

    const [
      walletCallsRes,
      transcriptRes,
      cliRes,
      chatRes,
      jobsRes,
    ] = await Promise.all([
      this.safeRun(
        'agent_transcript_cursors',
        () => this.repository.fetchWalletCallIds(boundary.resolvedThreadIds, timeoutMs),
        { map: new Map<string, ReadonlySet<string>>(), timedOut: false },
        coverage,
      ),
      this.safeBatchQuery<TranscriptTelemetryRow>(
        'transcript_events',
        () => this.repository.fetchNonCliTranscriptEvents({
          threadIds:           boundary.resolvedThreadIds,
          throughIso:          boundary.through,
          throughTranscriptId: boundary.throughTranscriptId,
          afterFloorIso:       transcriptAfterFloorIso,
          afterMinId:          transcriptAfterMinId,
          rowCap,
          previewLimitChars:   sqlPreviewChars,
          walletPattern,
          timeoutMs,
        }),
        coverage,
      ),
      this.safeBatchQuery<CliToolTelemetryRow>(
        'cli_tool_events',
        () => this.repository.fetchCliToolEvents({
          threadIds:           boundary.resolvedThreadIds,
          throughIso:          boundary.through,
          throughTranscriptId: boundary.throughTranscriptId,
          afterFloorIso:       transcriptAfterFloorIso,
          afterMinId:          transcriptAfterMinId,
          rowCap,
          previewLimitChars:   sqlPreviewChars,
          walletPattern,
          timeoutMs,
        }),
        coverage,
      ),
      this.safeBatchQuery<ChatTelemetryRow>(
        'chat_events',
        () => this.repository.fetchChatEvents({
          threadIds:         boundary.resolvedThreadIds,
          throughIso:        boundary.through,
          throughChatSeq:    boundary.throughChatSeq ?? null,
          isFrozenScope:     boundary.boundaryKind === 'frozen_scope',
          afterFloorIso:     chatAfterFloorIso,
          rowCap,
          previewLimitChars: sqlPreviewChars,
          walletPattern,
          timeoutMs,
        }),
        coverage,
      ),
      this.safeBatchQuery<JobLifecycleTelemetryRow>(
        'job_lifecycle',
        () => this.repository.fetchJobLifecycleEvents({
          jobIds:        boundary.resolvedJobIds,
          threadIds:     boundary.boundaryKind === 'frozen_scope' ? [] : boundary.resolvedThreadIds,
          throughIso:    boundary.through,
          walletPattern,
          timeoutMs,
        }),
        coverage,
      ),
    ]);

    if (walletCallsRes.timedOut) {
      this.recordTimeout(coverage, 'agent_transcript_cursors');
    }

    const anyRowCapHit = transcriptRes.rowCapHit || cliRes.rowCapHit || chatRes.rowCapHit || jobsRes.rowCapHit;
    this.applyBatchCoverage('transcript_events', 'transcript_row_cap', transcriptRes, rowCap, coverage);
    this.applyBatchCoverage('cli_tool_events', 'cli_tools_row_cap', cliRes, rowCap, coverage);
    this.applyBatchCoverage('chat_events', 'chat_row_cap', chatRes, rowCap, coverage);
    this.applyBatchCoverage('job_lifecycle', 'job_lifecycle_row_cap', jobsRes, rowCap, coverage);

    const normalized = this.normalizer.normalize({
      boundary,
      transcriptRows:        transcriptRes.rows,
      cliRows:               cliRes.rows,
      chatRows:              chatRes.rows,
      jobRows:               jobsRes.rows,
      walletCallIdsByThread: walletCallsRes.map,
      includeInputs,
      includeOutputs,
      previewByteBudget,
    });

    for (const threadId of normalized.fallbackThreads) {
      if (!coverage.fallbackThreads.includes(threadId)) {
        coverage.fallbackThreads.push(threadId);
      }
    }

    const eligible: SessionTimelineEntry[] = afterCursor
      ? normalized.entries.filter(entry => this.cursorCodec.isAfterCursor(entry, afterCursor, 'asc'))
      : [...normalized.entries];

    const pageEntries = eligible.slice(0, limit);
    const hasMore = eligible.length > limit || (anyRowCapHit && pageEntries.length === limit && pageEntries.length > 0);
    const lastEntry = pageEntries.length > 0 ? pageEntries[pageEntries.length - 1] : null;
    const nextCursor = hasMore && lastEntry
      ? this.cursorCodec.encodeCursor({
          v:          1,
          eventAtMs:  lastEntry.eventAtMs,
          sourceRank: lastEntry.sourceRank,
          primarySeq: lastEntry.primarySeq,
          tieId:      lastEntry.tieId,
          subIndex:   lastEntry.subIndex,
        })
      : null;

    const report: SessionTimelineReport = {
      boundaryKind: boundary.boundaryKind,
      scopeName:    boundary.scopeName,
      through:      boundary.through,
      entries:      pageEntries,
      limit,
      hasMore,
      nextAfter:    nextCursor,
      nextCursor,
      coverage,
    };

    this.walletGuard.assertNoWalletLeak(report, undefined, 'session timeline report');
    return report;
  }

  /**
   * Derives index-safe lower bounds for SQL pushdown from a validated 5-part
   * `afterCursor` without dropping microsecond ties or same-row sub-indexes.
   */
  private computeLowerBounds(afterCursor: TelemetryTimelineCursor | null): {
    readonly transcriptAfterFloorIso: string | null;
    readonly transcriptAfterMinId: string | null;
    readonly chatAfterFloorIso: string | null;
  } {
    if (!afterCursor) {
      return {
        transcriptAfterFloorIso: null,
        transcriptAfterMinId:    null,
        chatAfterFloorIso:       null,
      };
    }

    const sameMsIso = new Date(afterCursor.eventAtMs).toISOString();
    if (afterCursor.sourceRank === 0) {
      return {
        transcriptAfterFloorIso: sameMsIso,
        transcriptAfterMinId:    null,
        chatAfterFloorIso:       sameMsIso,
      };
    }
    if (afterCursor.sourceRank === 1) {
      return {
        transcriptAfterFloorIso: sameMsIso,
        transcriptAfterMinId:    afterCursor.primarySeq,
        chatAfterFloorIso:       sameMsIso,
      };
    }
    // sourceRank === 2 (chat): all transcript rows at eventAtMs were already before `afterCursor`.
    return {
      transcriptAfterFloorIso: new Date(afterCursor.eventAtMs + 1).toISOString(),
      transcriptAfterMinId:    null,
      chatAfterFloorIso:       sameMsIso,
    };
  }

  private async safeBatchQuery<T>(
    sourceName: string,
    queryFn: () => Promise<TelemetryQueryBatchResult<T>>,
    coverage: TelemetryCoverage,
  ): Promise<TelemetryQueryBatchResult<T>> {
    return this.safeRun(
      sourceName,
      queryFn,
      { rows: [], scannedRows: 0, rowCapHit: false, timedOut: true },
      coverage,
    );
  }

  private async safeRun<T>(
    sourceName: string,
    queryFn: () => Promise<T>,
    fallback: T,
    coverage: TelemetryCoverage,
  ): Promise<T> {
    try {
      return await queryFn();
    } catch (err) {
      if (this.isTimeoutError(err)) {
        this.recordTimeout(coverage, sourceName);
        return fallback;
      }
      throw err;
    }
  }

  private applyBatchCoverage<T>(
    sourceName: string,
    capLabel: string,
    result: TelemetryQueryBatchResult<T>,
    rowCap: number,
    coverage: TelemetryCoverage,
  ): void {
    coverage.scannedRows += result.scannedRows;
    if (result.rowCapHit) {
      coverage.complete = false;
      coverage.truncated = true;
      if (!coverage.capsHit.includes(capLabel)) {
        coverage.capsHit.push(capLabel);
      }
      coverage.notes.push(
        `Timeline scan for ${ sourceName } reached rowCap (${ rowCap }); advance with nextCursor to read later entries.`,
      );
    }
    if (result.timedOut) {
      this.recordTimeout(coverage, sourceName);
    }
  }

  private recordTimeout(coverage: TelemetryCoverage, sourceName: string): void {
    coverage.complete = false;
    if (!coverage.timedOutSources.includes(sourceName)) {
      coverage.timedOutSources.push(sourceName);
      coverage.notes.push(`Query timed out while reading ${ sourceName }; timeline page may be partial.`);
    }
  }

  private cloneCoverage(base: TelemetryCoverage, rowCap: number): TelemetryCoverage {
    return {
      complete:        base.complete,
      truncated:       base.truncated,
      capsHit:         [...base.capsHit],
      scannedRows:     base.scannedRows,
      threadCount:     base.threadCount,
      threadCap:       base.threadCap,
      depthCap:        base.depthCap,
      rowCap,
      timedOutSources: [...base.timedOutSources],
      fallbackThreads: [...base.fallbackThreads],
      notes:           [...base.notes],
    };
  }

  private isTimeoutError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const record = err as { code?: unknown; message?: unknown };
    if (record.code === '57014') return true;
    return typeof record.message === 'string' && /statement timeout|canceling statement due to statement timeout/i.test(record.message);
  }

  private clampPositiveInt(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.floor(value));
  }

  private clampRange(value: number | undefined, min: number, max: number, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(value)));
  }
}
