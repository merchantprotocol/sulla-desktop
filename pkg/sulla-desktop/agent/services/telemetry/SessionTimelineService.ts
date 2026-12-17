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
    const rowCap = this.clampPositiveInt(options.rowCap, this.defaults.defaultRowCap);
    const minPerBatch = limit + 1;
    const timeoutMs = this.clampPositiveInt(options.timeoutMs, this.defaults.statementTimeoutMs);
    const walletPattern = this.walletGuard.originPatternSource();
    const coverage = this.cloneCoverage(boundary.coverage, rowCap);

    const bounds = this.computeLowerBounds(afterCursor);

    const [
      walletCallsRes,
      transcriptMsgThreadsRes,
      initialTranscriptRes,
      initialCliRes,
      chatRes,
      jobsRes,
    ] = await Promise.all([
      this.safeRun(
        'agent_transcript_cursors',
        () => this.repository.fetchWalletCallIds(boundary.resolvedThreadIds, timeoutMs),
        { map: new Map<string, ReadonlySet<string>>(), timedOut: false },
        coverage,
      ),
      afterCursor !== null
        ? this.safeRun(
            'transcript_message_threads',
            () => this.repository.fetchThreadsWithTranscriptMessages({
              threadIds:           boundary.resolvedThreadIds,
              throughIso:          boundary.through,
              throughTranscriptId: boundary.throughTranscriptId,
              walletPattern,
              timeoutMs,
            }),
            { threadIds: new Set<string>() as ReadonlySet<string>, timedOut: false },
            coverage,
          )
        : Promise.resolve({ threadIds: new Set<string>() as ReadonlySet<string>, timedOut: false }),
      this.safeBatchQuery<TranscriptTelemetryRow>(
        'transcript_events',
        () => this.repository.fetchNonCliTranscriptEvents({
          threadIds:           boundary.resolvedThreadIds,
          throughIso:          boundary.through,
          throughTranscriptId: boundary.throughTranscriptId,
          afterFloorIso:       bounds.transcriptAfterFloorIso,
          afterMinId:          bounds.transcriptAfterMinId,
          rowCap,
          minPerBatch,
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
          afterFloorIso:       bounds.transcriptAfterFloorIso,
          afterMinId:          bounds.transcriptAfterMinId,
          rowCap,
          minPerBatch,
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
          afterFloorIso:     bounds.chatAfterFloorIso,
          rowCap,
          minPerBatch,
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

    // Guard against starvation on Page 2+: if a dense 120s dedup lookback window hit
    // `rowCap`, perform a tight post-cursor scan so post-cursor rows are never starved.
    let transcriptRes = initialTranscriptRes;
    let cliRes = initialCliRes;
    if (afterCursor !== null && (initialTranscriptRes.rowCapHit || initialCliRes.rowCapHit)) {
      const [tightTranscriptRes, tightCliRes] = await Promise.all([
        initialTranscriptRes.rowCapHit
          ? this.safeBatchQuery<TranscriptTelemetryRow>(
              'transcript_events',
              () => this.repository.fetchNonCliTranscriptEvents({
                threadIds:           boundary.resolvedThreadIds,
                throughIso:          boundary.through,
                throughTranscriptId: boundary.throughTranscriptId,
                afterFloorIso:       bounds.tightTranscriptAfterFloorIso,
                afterMinId:          bounds.tightTranscriptAfterMinId,
                rowCap,
                minPerBatch,
                previewLimitChars:   sqlPreviewChars,
                walletPattern,
                timeoutMs,
              }),
              coverage,
            )
          : Promise.resolve<TelemetryQueryBatchResult<TranscriptTelemetryRow> | null>(null),
        initialCliRes.rowCapHit
          ? this.safeBatchQuery<CliToolTelemetryRow>(
              'cli_tool_events',
              () => this.repository.fetchCliToolEvents({
                threadIds:           boundary.resolvedThreadIds,
                throughIso:          boundary.through,
                throughTranscriptId: boundary.throughTranscriptId,
                afterFloorIso:       bounds.tightTranscriptAfterFloorIso,
                afterMinId:          bounds.tightTranscriptAfterMinId,
                rowCap,
                minPerBatch,
                previewLimitChars:   sqlPreviewChars,
                walletPattern,
                timeoutMs,
              }),
              coverage,
            )
          : Promise.resolve<TelemetryQueryBatchResult<CliToolTelemetryRow> | null>(null),
      ]);

      if (tightTranscriptRes) {
        transcriptRes = this.mergeTranscriptBatch(initialTranscriptRes, tightTranscriptRes);
      }
      if (tightCliRes) {
        cliRes = this.mergeCliBatch(initialCliRes, tightCliRes);
      }
    }

    if (walletCallsRes.timedOut) {
      this.recordTimeout(coverage, 'agent_transcript_cursors');
    }
    if (transcriptMsgThreadsRes.timedOut) {
      this.recordTimeout(coverage, 'transcript_message_threads');
    }

    const anyRowCapHit = transcriptRes.rowCapHit || cliRes.rowCapHit || chatRes.rowCapHit || jobsRes.rowCapHit;
    this.applyBatchCoverage('transcript_events', 'transcript_row_cap', transcriptRes, rowCap, coverage);
    this.applyBatchCoverage('cli_tool_events', 'cli_tools_row_cap', cliRes, rowCap, coverage);
    this.applyBatchCoverage('chat_events', 'chat_row_cap', chatRes, rowCap, coverage);
    this.applyBatchCoverage('job_lifecycle', 'job_lifecycle_row_cap', jobsRes, rowCap, coverage);

    const normalized = this.normalizer.normalize({
      boundary,
      transcriptRows:                transcriptRes.rows,
      cliRows:                       cliRes.rows,
      chatRows:                      chatRes.rows,
      jobRows:                       jobsRes.rows,
      walletCallIdsByThread:         walletCallsRes.map,
      knownTranscriptMessageThreads: afterCursor !== null ? transcriptMsgThreadsRes.threadIds : undefined,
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
   * `afterCursor`. Widens transcript/CLI lower bounds by `CHAT_TWIN_WINDOW_MS`
   * (with `afterMinId = null`) so cross-page chat-twin and canonical/CLI dedup
   * stay invariant, while keeping `chatAfterFloorIso` tight at `afterCursor`
   * and retaining tight post-cursor transcript bounds for starvation recovery.
   */
  private computeLowerBounds(afterCursor: TelemetryTimelineCursor | null): {
    readonly transcriptAfterFloorIso: string | null;
    readonly transcriptAfterMinId: string | null;
    readonly tightTranscriptAfterFloorIso: string | null;
    readonly tightTranscriptAfterMinId: string | null;
    readonly chatAfterFloorIso: string | null;
  } {
    if (!afterCursor) {
      return {
        transcriptAfterFloorIso:      null,
        transcriptAfterMinId:         null,
        tightTranscriptAfterFloorIso: null,
        tightTranscriptAfterMinId:    null,
        chatAfterFloorIso:            null,
      };
    }

    const sameMsIso = new Date(afterCursor.eventAtMs).toISOString();
    const lookbackFloorIso = new Date(
      Math.max(0, afterCursor.eventAtMs - SessionTimelineNormalizer.CHAT_TWIN_WINDOW_MS),
    ).toISOString();

    if (afterCursor.sourceRank === 0) {
      return {
        transcriptAfterFloorIso:      lookbackFloorIso,
        transcriptAfterMinId:         null,
        tightTranscriptAfterFloorIso: sameMsIso,
        tightTranscriptAfterMinId:    null,
        chatAfterFloorIso:            sameMsIso,
      };
    }
    if (afterCursor.sourceRank === 1) {
      return {
        transcriptAfterFloorIso:      lookbackFloorIso,
        transcriptAfterMinId:         null,
        tightTranscriptAfterFloorIso: sameMsIso,
        tightTranscriptAfterMinId:    afterCursor.primarySeq,
        chatAfterFloorIso:            sameMsIso,
      };
    }
    // sourceRank === 2 (chat): all transcript rows at eventAtMs were already before `afterCursor`.
    return {
      transcriptAfterFloorIso:      lookbackFloorIso,
      transcriptAfterMinId:         null,
      tightTranscriptAfterFloorIso: new Date(afterCursor.eventAtMs + 1).toISOString(),
      tightTranscriptAfterMinId:    null,
      chatAfterFloorIso:            sameMsIso,
    };
  }

  private mergeTranscriptBatch(
    initial: TelemetryQueryBatchResult<TranscriptTelemetryRow>,
    postCursor: TelemetryQueryBatchResult<TranscriptTelemetryRow>,
  ): TelemetryQueryBatchResult<TranscriptTelemetryRow> {
    const byId = new Map<string, TranscriptTelemetryRow>();
    for (const row of initial.rows) {
      byId.set(row.rowId, row);
    }
    for (const row of postCursor.rows) {
      byId.set(row.rowId, row);
    }
    return {
      rows:        [...byId.values()],
      scannedRows: initial.scannedRows + postCursor.scannedRows,
      rowCapHit:   postCursor.timedOut ? initial.rowCapHit : postCursor.rowCapHit,
      timedOut:    initial.timedOut || postCursor.timedOut,
    };
  }

  private mergeCliBatch(
    initial: TelemetryQueryBatchResult<CliToolTelemetryRow>,
    postCursor: TelemetryQueryBatchResult<CliToolTelemetryRow>,
  ): TelemetryQueryBatchResult<CliToolTelemetryRow> {
    const byKey = new Map<string, CliToolTelemetryRow>();
    for (const row of initial.rows) {
      byKey.set(`${ row.shape }\u0000${ row.rowId }\u0000${ row.subIndex }`, row);
    }
    for (const row of postCursor.rows) {
      byKey.set(`${ row.shape }\u0000${ row.rowId }\u0000${ row.subIndex }`, row);
    }
    return {
      rows:        [...byKey.values()],
      scannedRows: initial.scannedRows + postCursor.scannedRows,
      rowCapHit:   postCursor.timedOut ? initial.rowCapHit : postCursor.rowCapHit,
      timedOut:    initial.timedOut || postCursor.timedOut,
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
