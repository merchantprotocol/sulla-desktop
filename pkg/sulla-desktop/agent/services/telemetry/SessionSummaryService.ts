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
import type {
  SessionCostReader,
  SessionCostReport,
  SessionSummaryCounts,
  SessionSummaryReport,
  SessionTimelineEntry,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryDiagnosticObservation,
  TelemetryToolUsageMetric,
  TelemetryTreeNode,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

export interface SessionSummaryServiceOptions {
  readonly defaultRowCap: number;
  readonly defaultTopToolsLimit: number;
  readonly statementTimeoutMs: number;
  readonly repeatedFailureThreshold: number;
  readonly consecutiveRetryThreshold: number;
}

export const DEFAULT_SESSION_SUMMARY_OPTIONS: SessionSummaryServiceOptions = Object.freeze({
  defaultRowCap:             5_000,
  defaultTopToolsLimit:      25,
  statementTimeoutMs:        5_000,
  repeatedFailureThreshold:  2,
  consecutiveRetryThreshold: 3,
});

export interface SessionSummaryReadOptions {
  readonly includeCost?: boolean;
  readonly includeDiagnostics?: boolean;
  readonly rowCap?: number;
  readonly topToolsLimit?: number;
  readonly timeoutMs?: number;
}

interface MutableToolMetric {
  toolName: string;
  totalCalls: number;
  workedCount: number;
  failedCount: number;
  noResultCount: number;
  resultNotStoredCount: number;
}

/**
 * Builds bounded `SessionSummaryReport` snapshots over a resolved
 * `TelemetryBoundary` (`live` or `frozen_scope`), combining metadata-only
 * transcript/chat/job telemetry, tool-call outcome aggregation, clearly
 * labeled diagnostic observations (never accepted findings), optional
 * composed cost reporting, honest coverage accounting, and defense-in-depth
 * crypto-wallet guards.
 */
export class SessionSummaryService {
  private static readonly UNHEALTHY_JOB_STATUSES: ReadonlySet<string> = new Set([
    'error',
    'failed',
    'lost',
    'blocked',
    'stopped',
  ]);

  constructor(
    private readonly repository: SessionTelemetryRepository = new SessionTelemetryRepository(),
    private readonly normalizer: SessionTimelineNormalizer = new SessionTimelineNormalizer(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly costReader: SessionCostReader | null = null,
    private readonly defaults: SessionSummaryServiceOptions = DEFAULT_SESSION_SUMMARY_OPTIONS,
  ) {}

  /**
   * Produces a complete, bounded `SessionSummaryReport` strictly at or before
   * `boundary.through` without dumping raw prompts or full tool payloads.
   */
  async buildSummary(
    boundary: TelemetryBoundary,
    options: SessionSummaryReadOptions = {},
  ): Promise<SessionSummaryReport> {
    const includeCost = options.includeCost !== false;
    const includeDiagnostics = options.includeDiagnostics !== false;
    const rowCap = this.clampPositiveInt(options.rowCap, this.defaults.defaultRowCap);
    const topToolsLimit = this.clampPositiveInt(options.topToolsLimit, this.defaults.defaultTopToolsLimit);
    const timeoutMs = this.clampPositiveInt(options.timeoutMs, this.defaults.statementTimeoutMs);
    const walletPattern = this.walletGuard.originPatternSource();
    const coverage = this.cloneCoverage(boundary.coverage, rowCap);

    const [
      walletCallsRes,
      transcriptRes,
      cliRes,
      chatRes,
      jobsRes,
      costReport,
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
          rowCap,
          previewLimitChars:   0,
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
          rowCap,
          previewLimitChars:   0,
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
          rowCap,
          previewLimitChars: 0,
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
      includeCost && this.costReader !== null
        ? this.readCostSafely(boundary, coverage)
        : Promise.resolve(null),
    ]);

    if (walletCallsRes.timedOut) {
      this.recordTimeout(coverage, 'agent_transcript_cursors');
    }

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
      includeInputs:         false,
      includeOutputs:        false,
      previewByteBudget:     0,
    });

    for (const threadId of normalized.fallbackThreads) {
      if (!coverage.fallbackThreads.includes(threadId)) {
        coverage.fallbackThreads.push(threadId);
      }
    }

    const safeTreeNodes = this.walletGuard.filterTreeNodes(boundary.treeNodes);
    const resolvedJobSet = new Set<string>(boundary.resolvedJobIds);
    for (const node of safeTreeNodes) {
      if (node.jobId) resolvedJobSet.add(node.jobId);
    }
    if (boundary.boundaryKind !== 'frozen_scope') {
      for (const jobRow of jobsRes.rows) {
        if (!this.walletGuard.touchesWalletText(jobRow.jobId)) {
          resolvedJobSet.add(jobRow.jobId);
        }
      }
    }

    const { observedStartAt, observedEndAt } = this.computeObservedBounds(
      normalized.observedStartAt,
      normalized.observedEndAt,
      safeTreeNodes,
      boundary.through,
    );

    const { counts, topTools } = this.aggregateCountsAndTools(
      normalized.entries,
      safeTreeNodes.length,
      resolvedJobSet.size,
      topToolsLimit,
    );

    const diagnostics = includeDiagnostics
      ? this.walletGuard.filterDiagnostics(
        this.detectDiagnostics(normalized.entries, safeTreeNodes, jobsRes.rows, boundary, coverage),
      )
      : [];

    coverage.threadCount = safeTreeNodes.length;

    const report: SessionSummaryReport = {
      boundaryKind:        boundary.boundaryKind,
      scopeName:           boundary.scopeName,
      through:             boundary.through,
      observedStartAt,
      observedEndAt,
      seedIds:             boundary.seedIds,
      resolvedThreadCount: safeTreeNodes.length,
      resolvedJobCount:    resolvedJobSet.size,
      treeNodes:           safeTreeNodes,
      counts,
      topTools,
      diagnostics,
      cost:                costReport,
      outcomeInventory:    boundary.outcomeInventory,
      coverage,
    };

    this.walletGuard.assertNoWalletLeak(report, undefined, 'session summary report');
    return report;
  }

  private aggregateCountsAndTools(
    entries: readonly SessionTimelineEntry[],
    threadCount: number,
    jobCount: number,
    topToolsLimit: number,
  ): { readonly counts: SessionSummaryCounts; readonly topTools: readonly TelemetryToolUsageMetric[] } {
    let toolCalls = 0;
    let worked = 0;
    let failed = 0;
    let noResultRecorded = 0;
    let resultNotStored = 0;
    let messages = 0;
    let lifecycleEvents = 0;

    const toolMetrics = new Map<string, MutableToolMetric>();

    for (const entry of entries) {
      if (entry.kind === 'tool_call') {
        toolCalls += 1;
        const toolName = entry.toolName ?? 'unknown_tool';
        let metric = toolMetrics.get(toolName);
        if (!metric) {
          metric = {
            toolName,
            totalCalls:           0,
            workedCount:          0,
            failedCount:          0,
            noResultCount:        0,
            resultNotStoredCount: 0,
          };
          toolMetrics.set(toolName, metric);
        }
        metric.totalCalls += 1;

        switch (entry.outcome) {
        case 'worked':
          worked += 1;
          metric.workedCount += 1;
          break;
        case 'failed':
          failed += 1;
          metric.failedCount += 1;
          break;
        case 'result_not_stored':
          resultNotStored += 1;
          metric.resultNotStoredCount += 1;
          break;
        case 'no_result_recorded':
        default:
          noResultRecorded += 1;
          metric.noResultCount += 1;
          break;
        }
      } else if (entry.kind === 'message') {
        messages += 1;
      } else if (
        entry.source === 'job_lifecycle'
        || entry.kind === 'graph_started'
        || entry.kind === 'graph_completed'
        || entry.kind === 'graph_aborted'
      ) {
        lifecycleEvents += 1;
      }
    }

    const topTools: TelemetryToolUsageMetric[] = [...toolMetrics.values()]
      .sort((a, b) => {
        if (b.totalCalls !== a.totalCalls) return b.totalCalls - a.totalCalls;
        return a.toolName < b.toolName ? -1 : a.toolName > b.toolName ? 1 : 0;
      })
      .slice(0, topToolsLimit)
      .map(m => ({
        toolName:             m.toolName,
        totalCalls:           m.totalCalls,
        workedCount:          m.workedCount,
        failedCount:          m.failedCount,
        noResultCount:        m.noResultCount,
        resultNotStoredCount: m.resultNotStoredCount,
      }));

    return {
      counts: {
        threads:          threadCount,
        jobs:             jobCount,
        toolCalls,
        worked,
        failed,
        noResultRecorded,
        resultNotStored,
        messages,
        lifecycleEvents,
      },
      topTools,
    };
  }

  /**
   * Produces structured `TelemetryDiagnosticObservation[]` strictly labeled as
   * diagnostic observations — never accepted findings.
   */
  private detectDiagnostics(
    entries: readonly SessionTimelineEntry[],
    treeNodes: readonly TelemetryTreeNode[],
    jobRows: readonly JobLifecycleTelemetryRow[],
    boundary: TelemetryBoundary,
    coverage: TelemetryCoverage,
  ): TelemetryDiagnosticObservation[] {
    const observations: TelemetryDiagnosticObservation[] = [];
    const throughIso = boundary.through;
    const throughMs = Date.parse(throughIso);
    const isFrozenScope = boundary.boundaryKind === 'frozen_scope';

    // 1. Repeated tool failures, retry loops, unpaired calls, and unstored results per thread.
    const failuresByThreadTool = new Map<string, { threadId: string; jobId: string | null; toolName: string; count: number }>();
    const unpairedByThread = new Map<string, { threadId: string; jobId: string | null; toolName: string | null; count: number }>();
    const unstoredByThread = new Map<string, { threadId: string; jobId: string | null; count: number }>();
    const toolSequenceByThread = new Map<string, SessionTimelineEntry[]>();

    for (const entry of entries) {
      if (entry.kind !== 'tool_call') continue;
      const threadKey = entry.canonicalThreadId;
      const toolName = entry.toolName ?? 'unknown_tool';

      const seq = toolSequenceByThread.get(threadKey) ?? [];
      seq.push(entry);
      toolSequenceByThread.set(threadKey, seq);

      if (entry.outcome === 'failed') {
        const key = `${ threadKey }\u0000${ toolName }`;
        const prev = failuresByThreadTool.get(key) ?? {
          threadId: threadKey,
          jobId:    entry.jobId,
          toolName,
          count:    0,
        };
        prev.count += 1;
        failuresByThreadTool.set(key, prev);
      } else if (entry.outcome === 'no_result_recorded') {
        const prev = unpairedByThread.get(threadKey) ?? {
          threadId: threadKey,
          jobId:    entry.jobId,
          toolName,
          count:    0,
        };
        prev.count += 1;
        prev.toolName = prev.count === 1 ? toolName : null;
        unpairedByThread.set(threadKey, prev);
      } else if (entry.outcome === 'result_not_stored') {
        const prev = unstoredByThread.get(threadKey) ?? {
          threadId: threadKey,
          jobId:    entry.jobId,
          count:    0,
        };
        prev.count += 1;
        unstoredByThread.set(threadKey, prev);
      }
    }

    for (const item of failuresByThreadTool.values()) {
      if (item.count >= this.defaults.repeatedFailureThreshold) {
        observations.push({
          code:     'REPEATED_TOOL_FAILURE',
          severity: item.count >= 4 ? 'error' : 'warning',
          message:  `Diagnostic observation (not an accepted finding): tool "${ item.toolName }" failed ${ item.count } times on thread ${ item.threadId }.`,
          threadId: item.threadId,
          jobId:    item.jobId,
          toolName: item.toolName,
          count:    item.count,
        });
      } else {
        observations.push({
          code:     'TOOL_FAILURE_OBSERVED',
          severity: 'info',
          message:  `Diagnostic observation (not an accepted finding): tool "${ item.toolName }" failed 1 time on thread ${ item.threadId }.`,
          threadId: item.threadId,
          jobId:    item.jobId,
          toolName: item.toolName,
          count:    item.count,
        });
      }
    }

    // Detect retry loops: any retry of a tool after a prior failure on the same thread,
    // OR >= N consecutive calls to the same tool on the same thread.
    for (const [threadId, seq] of toolSequenceByThread.entries()) {
      const retryCountByTool = new Map<string, { count: number; jobId: string | null }>();
      const failedToolsSeen = new Set<string>();
      let runTool: string | null = null;
      let runLen = 0;

      for (let i = 0; i < seq.length; i++) {
        const current = seq[i];
        const toolName = current.toolName ?? 'unknown_tool';
        const prev = i > 0 ? seq[i - 1] : null;

        if (failedToolsSeen.has(toolName)) {
          const rec = retryCountByTool.get(toolName) ?? { count: 0, jobId: current.jobId };
          rec.count += 1;
          retryCountByTool.set(toolName, rec);
        }
        if (current.outcome === 'failed') {
          failedToolsSeen.add(toolName);
        }

        if (toolName === runTool) {
          runLen += 1;
        } else {
          if (runTool !== null && runLen >= this.defaults.consecutiveRetryThreshold) {
            const rec = retryCountByTool.get(runTool) ?? { count: 0, jobId: prev?.jobId ?? null };
            rec.count = Math.max(rec.count, runLen);
            retryCountByTool.set(runTool, rec);
          }
          runTool = toolName;
          runLen = 1;
        }
      }

      if (runTool !== null && runLen >= this.defaults.consecutiveRetryThreshold) {
        const last = seq[seq.length - 1];
        const rec = retryCountByTool.get(runTool) ?? { count: 0, jobId: last?.jobId ?? null };
        rec.count = Math.max(rec.count, runLen);
        retryCountByTool.set(runTool, rec);
      }

      for (const [toolName, rec] of retryCountByTool.entries()) {
        observations.push({
          code:     'TOOL_RETRY_LOOP',
          severity: 'warning',
          message:  `Diagnostic observation (not an accepted finding): repeated retries detected for tool "${ toolName }" (${ rec.count } retry/consecutive calls) on thread ${ threadId }.`,
          threadId,
          jobId:    rec.jobId,
          toolName,
          count:    rec.count,
        });
      }
    }

    for (const item of unpairedByThread.values()) {
      observations.push({
        code:     'UNPAIRED_TOOL_CALL',
        severity: 'warning',
        message:  `Diagnostic observation (not an accepted finding): ${ item.count } tool call(s) on thread ${ item.threadId } have no result recorded at or before ${ throughIso } (in-flight, crashed, or completed after cutoff).`,
        threadId: item.threadId,
        jobId:    item.jobId,
        toolName: item.toolName,
        count:    item.count,
      });
    }

    for (const item of unstoredByThread.values()) {
      observations.push({
        code:     'RESULT_NOT_STORED',
        severity: 'info',
        message:  `Diagnostic observation (not an accepted finding): ${ item.count } tool call(s) on thread ${ item.threadId } had oversized results omitted by transcript storage truncation.`,
        threadId: item.threadId,
        jobId:    item.jobId,
        toolName: null,
        count:    item.count,
      });
    }

    // 2. Unhealthy child jobs observed at or before `through`.
    const evaluatedJobIds = new Set<string>();
    const reportedUnhealthyJobs = new Set<string>();
    if (isFrozenScope) {
      // MF-4 & GAP-A3-5: For frozen scopes, derive CHILD_JOB_UNHEALTHY from frozen
      // boundary.treeNodes (including depth === 0 nodes with jobId !== null) rather than
      // mutable live jobRow.taskStatus/jobStatus.
      const frozenJobNodeIds = new Set<string>();
      for (const node of treeNodes) {
        if (!node.jobId) continue;
        frozenJobNodeIds.add(node.jobId);
        if (reportedUnhealthyJobs.has(node.jobId)) continue;
        const status = (node.status ?? '').toLowerCase();
        if (!SessionSummaryService.UNHEALTHY_JOB_STATUSES.has(status)) continue;
        reportedUnhealthyJobs.add(node.jobId);
        observations.push({
          code:     'CHILD_JOB_UNHEALTHY',
          severity: status === 'error' || status === 'failed' || status === 'lost' ? 'error' : 'warning',
          message:  `Diagnostic observation (not an accepted finding): child job ${ node.jobId } has status "${ status }".`,
          threadId: node.threadId,
          jobId:    node.jobId,
          toolName: null,
          count:    1,
        });
      }

      // For direct-seed jobs that had no treeNode at freeze time, only consider rows
      // whose finish timestamp is finite and strictly <= throughMs (never NaN or > throughMs).
      for (const jobRow of jobRows) {
        if (frozenJobNodeIds.has(jobRow.jobId) || reportedUnhealthyJobs.has(jobRow.jobId)) continue;
        const finishedMs = jobRow.finishedAtMs ?? (jobRow.finishedAt ? Date.parse(jobRow.finishedAt) : Number.NaN);
        if (!Number.isFinite(finishedMs) || finishedMs > throughMs) continue;
        const status = (jobRow.taskStatus ?? jobRow.jobStatus ?? '').toLowerCase();
        if (!SessionSummaryService.UNHEALTHY_JOB_STATUSES.has(status)) continue;
        reportedUnhealthyJobs.add(jobRow.jobId);
        observations.push({
          code:     'CHILD_JOB_UNHEALTHY',
          severity: status === 'error' || status === 'failed' || status === 'lost' ? 'error' : 'warning',
          message:  `Diagnostic observation (not an accepted finding): child job ${ jobRow.jobId } has status "${ status }".`,
          threadId: jobRow.threadId,
          jobId:    jobRow.jobId,
          toolName: null,
          count:    1,
        });
      }
    } else {
      for (const jobRow of jobRows) {
        evaluatedJobIds.add(jobRow.jobId);
        const finishedMs = jobRow.finishedAtMs ?? (jobRow.finishedAt ? Date.parse(jobRow.finishedAt) : Number.NaN);
        const finishedWithinBoundary = Number.isFinite(finishedMs) && finishedMs <= throughMs;
        const status = (jobRow.taskStatus ?? jobRow.jobStatus ?? '').toLowerCase();
        if (!SessionSummaryService.UNHEALTHY_JOB_STATUSES.has(status)) continue;
        // Only flag terminal error/stopped statuses when their finish time is within the boundary (or no finish timestamp exists).
        if (Number.isFinite(finishedMs) && !finishedWithinBoundary) continue;
        if (reportedUnhealthyJobs.has(jobRow.jobId)) continue;
        reportedUnhealthyJobs.add(jobRow.jobId);

        observations.push({
          code:     'CHILD_JOB_UNHEALTHY',
          severity: status === 'error' || status === 'failed' || status === 'lost' ? 'error' : 'warning',
          message:  `Diagnostic observation (not an accepted finding): child job ${ jobRow.jobId } has status "${ status }".`,
          threadId: jobRow.threadId,
          jobId:    jobRow.jobId,
          toolName: null,
          count:    1,
        });
      }

      for (const node of treeNodes) {
        if (
          node.depth === 0
          || !node.jobId
          || evaluatedJobIds.has(node.jobId)
          || reportedUnhealthyJobs.has(node.jobId)
        ) {
          continue;
        }
        const status = (node.status ?? '').toLowerCase();
        if (!SessionSummaryService.UNHEALTHY_JOB_STATUSES.has(status)) continue;
        reportedUnhealthyJobs.add(node.jobId);
        observations.push({
          code:     'CHILD_JOB_UNHEALTHY',
          severity: status === 'error' || status === 'failed' || status === 'lost' ? 'error' : 'warning',
          message:  `Diagnostic observation (not an accepted finding): child job ${ node.jobId } has status "${ status }".`,
          threadId: node.threadId,
          jobId:    node.jobId,
          toolName: null,
          count:    1,
        });
      }
    }

    // 3. Incomplete coverage / caps / timeouts.
    if (!coverage.complete || coverage.truncated || coverage.timedOutSources.length > 0) {
      const reasons: string[] = [];
      if (coverage.capsHit.length > 0) reasons.push(`caps hit: ${ coverage.capsHit.join(', ') }`);
      if (coverage.timedOutSources.length > 0) reasons.push(`timed out: ${ coverage.timedOutSources.join(', ') }`);
      observations.push({
        code:     'COVERAGE_INCOMPLETE',
        severity: 'warning',
        message:  `Diagnostic observation (not an accepted finding): telemetry coverage is partial (${ reasons.join('; ') || 'truncated' }).`,
        threadId: null,
        jobId:    null,
        toolName: null,
        count:    Math.max(1, coverage.capsHit.length + coverage.timedOutSources.length),
      });
    }

    return observations;
  }

  private computeObservedBounds(
    eventsStartAt: string | null,
    eventsEndAt: string | null,
    treeNodes: readonly TelemetryTreeNode[],
    throughIso: string,
  ): { readonly observedStartAt: string | null; readonly observedEndAt: string | null } {
    const throughMs = Date.parse(throughIso);
    let minMs = eventsStartAt ? Date.parse(eventsStartAt) : Number.POSITIVE_INFINITY;
    let maxMs = eventsEndAt ? Date.parse(eventsEndAt) : Number.NEGATIVE_INFINITY;

    if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
      for (const node of treeNodes) {
        for (const candidate of [node.createdAt, node.finishedAt]) {
          if (!candidate) continue;
          const ms = Date.parse(candidate);
          if (!Number.isFinite(ms) || (Number.isFinite(throughMs) && ms > throughMs)) continue;
          if (ms < minMs) minMs = ms;
          if (ms > maxMs) maxMs = ms;
        }
      }
    }

    return {
      observedStartAt: Number.isFinite(minMs) ? new Date(minMs).toISOString() : null,
      observedEndAt:   Number.isFinite(maxMs) ? new Date(maxMs).toISOString() : null,
    };
  }

  private async readCostSafely(
    boundary: TelemetryBoundary,
    coverage: TelemetryCoverage,
  ): Promise<SessionCostReport | null> {
    if (!this.costReader) return null;
    try {
      const cost = await this.costReader.readCost(boundary);
      if (!cost.coverage.complete) {
        coverage.complete = false;
      }
      if (cost.coverage.truncated) {
        coverage.truncated = true;
      }
      for (const cap of cost.coverage.capsHit) {
        if (!coverage.capsHit.includes(cap)) coverage.capsHit.push(cap);
      }
      for (const src of cost.coverage.timedOutSources) {
        if (!coverage.timedOutSources.includes(src)) coverage.timedOutSources.push(src);
      }
      return cost;
    } catch (err) {
      if (this.isTimeoutError(err)) {
        this.recordTimeout(coverage, 'session_cost');
        return null;
      }
      coverage.complete = false;
      coverage.notes.push('Cost reader failed while assembling session summary; cost omitted.');
      return null;
    }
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
        `Summary scan for ${ sourceName } reached rowCap (${ rowCap }); counts and diagnostics reflect the first ${ rowCap } rows.`,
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
      coverage.notes.push(`Query timed out while reading ${ sourceName }; summary results may be partial.`);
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
}
