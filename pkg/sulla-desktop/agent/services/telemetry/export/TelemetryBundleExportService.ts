// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import {
  TelemetryExportRepository,
  type ChatExportRow,
  type TranscriptExportRow,
} from '../../../database/models/TelemetryExportRepository';
import { SessionCostService } from '../SessionCostService';
import { SessionSummaryService } from '../SessionSummaryService';
import { SessionTimelineService } from '../SessionTimelineService';
import { PromptSnapshotReferenceResolver } from '../../PromptSnapshotReferenceResolver';
import { TelemetryCursorCodec } from '../TelemetryCursorCodec';
import type {
  SessionCostReport,
  SessionSummaryReport,
  SessionTimelineEntry,
  TelemetryCoverage,
  TelemetryTimelineCursor,
} from '../TelemetryTypes';
import { TelemetryWalletGuard, TelemetryWalletLeakError } from '../TelemetryWalletGuard';
import { TelemetryAtomicBundleWriter } from './TelemetryAtomicBundleWriter';
import { TelemetryExportPathGuard } from './TelemetryExportPathGuard';
import {
  TELEMETRY_BUNDLE_SCHEMA_VERSION,
  type ExportableTelemetryBoundary,
  type ExportedChatEntry,
  type ExportedTranscriptEntry,
  type TelemetryBundleBoundarySnapshot,
  type TelemetryBundleDocument,
  type TelemetryBundleFormat,
  type TelemetryBundleNdjsonFooterRecord,
  type TelemetryBundleNdjsonRecord,
  type TelemetryExportCounts,
  type TelemetryExportError,
  type TelemetryExportErrorCode,
  type TelemetryExportRequest,
  type TelemetryExportResult,
  type TelemetryExportScopeManifest,
  type TelemetryExportSummary,
} from './TelemetryExportTypes';

/** Configurable bounds protecting memory and Postgres during bundle assembly. */
export interface TelemetryBundleExportLimits {
  readonly timelinePageSize: number;
  readonly maxTimelinePages: number;
  readonly maxTimelineEntries: number;
  readonly transcriptPageSize: number;
  readonly maxTranscriptRows: number;
  readonly chatPageSize: number;
  readonly maxChatRows: number;
  readonly maxBundleBytes: number;
  readonly defaultOutputLimit: number;
  readonly statementTimeoutMs: number;
}

export const DEFAULT_TELEMETRY_BUNDLE_EXPORT_LIMITS: TelemetryBundleExportLimits = Object.freeze({
  timelinePageSize:   500,
  maxTimelinePages:   40,
  maxTimelineEntries: 20_000,
  transcriptPageSize: 500,
  maxTranscriptRows:  10_000,
  chatPageSize:       500,
  maxChatRows:        10_000,
  maxBundleBytes:     64 * 1024 * 1024, // 64 MiB hard cap before disk write
  defaultOutputLimit: 16_384,
  statementTimeoutMs: 5_000,
});

interface ValidatedExportOptions {
  readonly outputPath: string;
  readonly format: TelemetryBundleFormat;
  readonly includeInputs: boolean;
  readonly includeOutputs: boolean;
  readonly outputLimit: number;
  readonly maxTimelinePages: number;
  readonly maxTimelineEntries: number;
  readonly maxTranscriptRows: number;
  readonly maxChatRows: number;
  readonly maxBundleBytes: number;
  readonly timeoutMs: number;
}

/**
 * Exports a resolved `ExportableTelemetryBoundary` (`live` or `frozen_scope`)
 * to a complete, self-contained, wallet-sealed file on disk in canonical UTF-8
 * JSON (`format: 'json'`) or streaming-record NDJSON (`format: 'ndjson'`).
 *
 * Enforces:
 * - Fast-fail path safety via `TelemetryExportPathGuard` before any DB query
 * - Paginated full timeline collection (bounded page/entry ceiling, never
 *   silently capped at `SessionTimelineService`'s default 50-entry page)
 * - Defense-in-depth wallet seal: SQL full-payload seals + Node-side filtering
 *   across `(transcriptThreadId, threadId, canonicalThreadId, conversationId)` +
 *   `assertNoWalletLeak` on every assembled section AND on the complete
 *   serialized UTF-8 JSON / every NDJSON line BEFORE `writeExclusive` is called,
 *   guaranteeing zero bytes on disk if any leak is detected
 * - Deterministic SHA-256 `contentDigest` (`sha256:<64-hex>`)
 * - Atomic no-overwrite disk publication via `TelemetryAtomicBundleWriter`
 */
export class TelemetryBundleExportService {
  private static readonly GENERIC_NOT_FOUND_ERROR: TelemetryExportError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'No matching session or job was found.',
    field:   null,
  });

  constructor(
    private readonly summaryService: SessionSummaryService = new SessionSummaryService(),
    private readonly costService: SessionCostService = new SessionCostService(),
    private readonly timelineService: SessionTimelineService = new SessionTimelineService(),
    private readonly exportRepository: TelemetryExportRepository = new TelemetryExportRepository(),
    private readonly pathGuard: TelemetryExportPathGuard = new TelemetryExportPathGuard(),
    private readonly atomicWriter: TelemetryAtomicBundleWriter = new TelemetryAtomicBundleWriter(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly cursorCodec: TelemetryCursorCodec = new TelemetryCursorCodec(),
    private readonly clock: () => Date = () => new Date(),
    private readonly limits: TelemetryBundleExportLimits = DEFAULT_TELEMETRY_BUNDLE_EXPORT_LIMITS,
    private readonly promptSnapshots: PromptSnapshotReferenceResolver = new PromptSnapshotReferenceResolver(),
  ) {}

  /** Alias matching Story 2 MF-2 naming (`exportBundle(boundary, options)`). */
  exportBundle(
    boundary: ExportableTelemetryBoundary,
    request: TelemetryExportRequest,
    scopeManifest?: TelemetryExportScopeManifest | null,
  ): Promise<TelemetryExportResult<TelemetryExportSummary>> {
    return this.exportBoundary(boundary, request, scopeManifest);
  }

  /**
   * Validates destination safety first, gathers wallet-sealed telemetry strictly
   * inside `boundary`, verifies zero wallet leaks across every section and the
   * complete serialized UTF-8 output, computes SHA-256 `contentDigest`, and
   * atomically writes the bundle with zero overwrite risk.
   */
  async exportBoundary(
    boundary: ExportableTelemetryBoundary,
    request: TelemetryExportRequest,
    scopeManifest?: TelemetryExportScopeManifest | null,
  ): Promise<TelemetryExportResult<TelemetryExportSummary>> {
    // 0. Validate export options before touching disk or Postgres.
    const validatedOptions = this.validateOptions(request);
    if (!validatedOptions.ok) return validatedOptions;
    const opts = validatedOptions.data;

    // 1. Fast-fail path safety check before any DB work.
    const resolvedPathResult = await this.pathGuard.validateAndResolve(opts.outputPath, 'outputPath');
    if (!resolvedPathResult.ok) return resolvedPathResult;
    const resolvedPath = resolvedPathResult.data;

    const effectiveManifest: TelemetryExportScopeManifest | null = scopeManifest !== undefined
      ? scopeManifest
      : (request.scopeManifest ?? null);

    try {
      // 2. Sanitize boundary metadata and prepare exclusion sets.
      const prepared = this.prepareBoundary(boundary);
      if (prepared.queryThreadIds.length === 0 && prepared.cleanJobIds.length === 0) {
        return { ok: false, error: TelemetryBundleExportService.GENERIC_NOT_FOUND_ERROR };
      }

      if (effectiveManifest !== null) {
        this.walletGuard.assertNoWalletLeak(effectiveManifest, prepared.allExcludedIds, 'export scopeManifest');
      }

      const walletPattern = this.walletGuard.originPatternSource();
      const coverage = this.cloneCoverage(boundary.coverage);

      // 3. Gather read-only telemetry strictly inside `boundary`.
      const [
        summaryRaw,
        costReport,
        timelineCollected,
        walletCallsRes,
        transcriptRes,
        chatRes,
      ] = await Promise.all([
        this.summaryService.buildSummary(boundary, {
          includeCost:        false,
          includeDiagnostics: true,
          timeoutMs:          opts.timeoutMs,
        }),
        this.costService.readCost(boundary),
        this.collectPaginatedTimeline(boundary, opts),
        this.exportRepository.fetchWalletCallIds(prepared.queryThreadIds, opts.timeoutMs),
        this.exportRepository.fetchTranscriptExportRows({
          threadIds:           prepared.queryThreadIds,
          throughIso:          boundary.through,
          throughTranscriptId: boundary.throughTranscriptId,
          walletPattern,
          pageSize:            this.limits.transcriptPageSize,
          rowCap:              opts.maxTranscriptRows,
          timeoutMs:           opts.timeoutMs,
        }),
        this.exportRepository.fetchChatExportRows({
          threadIds:      prepared.queryThreadIds,
          boundaryKind:   boundary.boundaryKind,
          throughIso:     boundary.through,
          throughChatSeq: boundary.throughChatSeq ?? null,
          walletPattern,
          pageSize:       this.limits.chatPageSize,
          rowCap:         opts.maxChatRows,
          timeoutMs:      opts.timeoutMs,
        }),
      ]);

      // Fetch any wallet_call_ids stored specifically under chat conversation_ids
      // not already present in queryThreadIds (parity with SQL chatWalletIdSeal),
      // then canonicalize across all thread aliases into shared canonical Sets (MF-2).
      const rawWalletCallIds = new Map<string, Set<string>>();
      this.mergeWalletCallIds(rawWalletCallIds, walletCallsRes.map);
      const extraConversationIds = this.collectExtraConversationIds(chatRes.rows, prepared.queryThreadIdSet);
      let extraWalletCursorsTimedOut = false;
      if (extraConversationIds.length > 0) {
        const extraRes = await this.exportRepository.fetchWalletCallIds(extraConversationIds, opts.timeoutMs);
        extraWalletCursorsTimedOut = extraRes.timedOut;
        this.mergeWalletCallIds(rawWalletCallIds, extraRes.map);
      }

      const effectiveCanonicalMap = this.extendCanonicalMapWithChatRows(prepared.canonicalMap, chatRes.rows);
      const walletCallIdsByThread = this.buildCanonicalWalletMap(rawWalletCallIds, effectiveCanonicalMap);

      // Merge honest coverage across all telemetry readers and export scans.
      const baseScannedRows = boundary.coverage.scannedRows;
      this.mergeCoverage(coverage, summaryRaw.coverage, baseScannedRows);
      this.mergeCoverage(coverage, costReport.coverage, baseScannedRows);
      this.mergeCoverage(coverage, timelineCollected.coverage, baseScannedRows);
      if (walletCallsRes.timedOut || extraWalletCursorsTimedOut) {
        this.recordTimeout(coverage, 'agent_transcript_cursors');
      }

      coverage.scannedRows += transcriptRes.scannedRows + chatRes.scannedRows;
      if (transcriptRes.rowCapHit) {
        coverage.complete = false;
        coverage.truncated = true;
        this.addUnique(coverage.capsHit, 'export_transcript_row_cap');
        coverage.notes.push(
          `Export transcript scan reached maxTranscriptRows (${ opts.maxTranscriptRows }); transcriptEntries is truncated.`,
        );
      }
      if (transcriptRes.timedOut) {
        this.recordTimeout(coverage, 'export_transcript_messages');
      }
      if (chatRes.rowCapHit) {
        coverage.complete = false;
        coverage.truncated = true;
        this.addUnique(coverage.capsHit, 'export_chat_row_cap');
        coverage.notes.push(
          `Export chat scan reached maxChatRows (${ opts.maxChatRows }); chatEntries is truncated.`,
        );
      }
      if (chatRes.timedOut) {
        this.recordTimeout(coverage, 'export_conversation_messages');
      }
      coverage.threadCount = prepared.boundarySnapshot.treeNodes.length;

      // 4. Node-side defense-in-depth wallet filtering across timeline, transcript, and chat rows.
      const safeTimeline = this.walletGuard.filterTimelineEntries(
        timelineCollected.entries,
        prepared.excludedThreadIds,
        walletCallIdsByThread,
        prepared.excludedJobIds,
      );

      const safeTranscriptEntries = this.filterAndMapTranscriptRows(
        this.resolvePromptSnapshotRows(transcriptRes.rows).filter(row => !this.isCliPromptSnapshotRow(row)),
        prepared.canonicalMap,
        prepared.excludedThreadIds,
        prepared.excludedJobIds,
        walletCallIdsByThread,
      );

      const safeChatEntries = this.filterAndMapChatRows(
        chatRes.rows,
        prepared.canonicalMap,
        prepared.excludedThreadIds,
        walletCallIdsByThread,
      );

      const finalSummary: SessionSummaryReport = {
        ...summaryRaw,
        cost: summaryRaw.cost ?? costReport,
      };

      const counts: TelemetryExportCounts = {
        threads:           prepared.boundarySnapshot.treeNodes.length,
        jobs:              prepared.boundarySnapshot.resolvedJobIds.length,
        timelineEntries:   safeTimeline.length,
        transcriptEntries: safeTranscriptEntries.length,
        chatEntries:       safeChatEntries.length,
      };

      // Section-by-section defense-in-depth wallet leak assertion.
      this.walletGuard.assertNoWalletLeak(prepared.boundarySnapshot, prepared.allExcludedIds, 'export boundary');
      if (effectiveManifest !== null) {
        this.walletGuard.assertNoWalletLeak(effectiveManifest, prepared.allExcludedIds, 'export scopeManifest');
      }
      this.walletGuard.assertNoWalletLeak(boundary.pricingContext, prepared.allExcludedIds, 'export pricingSnapshot');
      if (boundary.outcomeInventory !== null) {
        this.walletGuard.assertNoWalletLeak(boundary.outcomeInventory, prepared.allExcludedIds, 'export outcomeInventory');
      }
      this.walletGuard.assertNoWalletLeak(finalSummary, prepared.allExcludedIds, 'export summary');
      this.walletGuard.assertNoWalletLeak(costReport, prepared.allExcludedIds, 'export cost');
      this.walletGuard.assertNoWalletLeak(safeTimeline, prepared.allExcludedIds, 'export timeline');
      this.walletGuard.assertNoWalletLeak(safeTranscriptEntries, prepared.allExcludedIds, 'export transcriptEntries');
      this.walletGuard.assertNoWalletLeak(safeChatEntries, prepared.allExcludedIds, 'export chatEntries');
      this.walletGuard.assertNoWalletLeak(coverage, prepared.allExcludedIds, 'export coverage');

      const exportedAt = this.clock().toISOString();

      // 5. Serialize completely, compute SHA-256 contentDigest, check byte cap,
      //    and assert zero wallet leak on the final serialized UTF-8 payload BEFORE
      //    a single byte touches disk (MF-6 zero-bytes-on-disk guarantee).
      let contentDigest: string;
      let writePayload: string | readonly string[];

      if (opts.format === 'json') {
        const built = this.serializeJsonBundle({
          exportedAt,
          boundarySnapshot:  prepared.boundarySnapshot,
          scopeManifest:     effectiveManifest,
          pricingSnapshot:   boundary.pricingContext,
          outcomeInventory:  boundary.outcomeInventory,
          summary:           finalSummary,
          cost:              costReport,
          timeline:          safeTimeline,
          transcriptEntries: safeTranscriptEntries,
          chatEntries:       safeChatEntries,
          coverage,
          excludedIds:       prepared.allExcludedIds,
          maxBundleBytes:    opts.maxBundleBytes,
        });
        if (!built.ok) return built;
        contentDigest = built.data.contentDigest;
        writePayload = built.data.serialized;
      } else {
        const built = this.serializeNdjsonBundle({
          exportedAt,
          boundarySnapshot:  prepared.boundarySnapshot,
          scopeManifest:     effectiveManifest,
          pricingSnapshot:   boundary.pricingContext,
          outcomeInventory:  boundary.outcomeInventory,
          summary:           finalSummary,
          cost:              costReport,
          timeline:          safeTimeline,
          transcriptEntries: safeTranscriptEntries,
          chatEntries:       safeChatEntries,
          counts,
          coverage,
          excludedIds:       prepared.allExcludedIds,
          maxBundleBytes:    opts.maxBundleBytes,
        });
        if (!built.ok) return built;
        contentDigest = built.data.contentDigest;
        writePayload = built.data.lines;
      }

      // 6. Atomically publish to disk with zero clobber race.
      const writeResult = await this.atomicWriter.writeExclusive(resolvedPath, writePayload);
      if (!writeResult.ok) return writeResult;

      return {
        ok:   true,
        data: {
          outputPath:    writeResult.data.outputPath,
          format:        opts.format,
          schemaVersion: TELEMETRY_BUNDLE_SCHEMA_VERSION,
          contentDigest,
          bytesWritten:  writeResult.data.bytesWritten,
          counts,
          boundaryKind:  boundary.boundaryKind,
          scopeName:     prepared.boundarySnapshot.scopeName,
          through:       boundary.through,
          coverage,
        },
      };
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: TelemetryBundleExportService.GENERIC_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  private async collectPaginatedTimeline(
    boundary: ExportableTelemetryBoundary,
    opts: ValidatedExportOptions,
  ): Promise<{ readonly entries: SessionTimelineEntry[]; readonly coverage: TelemetryCoverage }> {
    const entries: SessionTimelineEntry[] = [];
    const seenActionIds = new Set<string>();
    const coverage = this.cloneCoverage(boundary.coverage);
    const pageLimit = Math.min(this.limits.timelinePageSize, opts.maxTimelineEntries);

    let afterCursor: TelemetryTimelineCursor | null = null;
    let previousCursorToken: string | null = null;
    let pageCount = 0;

    while (pageCount < opts.maxTimelinePages && entries.length < opts.maxTimelineEntries) {
      const remaining = opts.maxTimelineEntries - entries.length;
      const page = await this.timelineService.readTimeline(boundary, {
        limit:          Math.min(pageLimit, remaining),
        afterCursor,
        includeInputs:  opts.includeInputs,
        includeOutputs: opts.includeOutputs,
        outputLimit:    opts.outputLimit,
        timeoutMs:      opts.timeoutMs,
      });
      pageCount += 1;
      this.mergeCoverage(coverage, page.coverage, boundary.coverage.scannedRows);

      let addedThisPage = 0;
      for (const entry of page.entries) {
        if (seenActionIds.has(entry.actionId)) continue;
        seenActionIds.add(entry.actionId);
        entries.push(entry);
        addedThisPage += 1;
        if (entries.length >= opts.maxTimelineEntries) break;
      }

      if (!page.hasMore || !page.nextCursor) {
        break;
      }

      if (entries.length >= opts.maxTimelineEntries || pageCount >= opts.maxTimelinePages) {
        coverage.complete = false;
        coverage.truncated = true;
        this.addUnique(coverage.capsHit, 'export_timeline_cap');
        coverage.notes.push(
          `Export timeline pagination stopped at cap (${ entries.length } entries / ${ pageCount } pages); additional timeline entries exist.`,
        );
        break;
      }

      if (page.nextCursor === previousCursorToken || addedThisPage === 0) {
        coverage.complete = false;
        coverage.truncated = true;
        this.addUnique(coverage.capsHit, 'export_timeline_cursor_stall');
        coverage.notes.push('Export timeline pagination halted because nextCursor did not advance.');
        break;
      }

      const decoded = this.cursorCodec.decodeCursor(page.nextCursor, 'after');
      if (!decoded.ok) {
        coverage.complete = false;
        coverage.truncated = true;
        this.addUnique(coverage.capsHit, 'export_timeline_cursor_invalid');
        coverage.notes.push('Export timeline pagination halted because nextCursor could not be decoded.');
        break;
      }

      previousCursorToken = page.nextCursor;
      afterCursor = decoded.value;
    }

    return { entries, coverage };
  }

  private prepareBoundary(boundary: ExportableTelemetryBoundary): {
    readonly boundarySnapshot: TelemetryBundleBoundarySnapshot;
    readonly canonicalMap: Map<string, string>;
    readonly queryThreadIds: string[];
    readonly queryThreadIdSet: Set<string>;
    readonly cleanJobIds: string[];
    readonly excludedThreadIds: Set<string>;
    readonly excludedJobIds: Set<string>;
    readonly allExcludedIds: Set<string>;
  } {
    const excludedThreadIds = new Set<string>();
    const excludedJobIds = new Set<string>();

    const rawCanonicalEntries = Object.entries(boundary.canonicalThreadMap ?? {});
    for (const [alias, canonical] of rawCanonicalEntries) {
      if (this.walletGuard.touchesWalletText(alias) || this.walletGuard.touchesWalletText(canonical)) {
        excludedThreadIds.add(alias);
        excludedThreadIds.add(canonical);
      }
    }
    for (const threadId of boundary.resolvedThreadIds) {
      if (this.walletGuard.touchesWalletText(threadId)) {
        excludedThreadIds.add(threadId);
      }
    }
    for (const jobId of boundary.resolvedJobIds) {
      if (this.walletGuard.touchesWalletText(jobId)) {
        excludedJobIds.add(jobId);
      }
    }
    for (const node of boundary.treeNodes) {
      if (
        this.walletGuard.touchesWalletText([
          node.threadId,
          node.jobId,
          node.agentId,
          node.label,
          node.status,
        ])
      ) {
        excludedThreadIds.add(node.threadId);
        if (node.jobId) excludedJobIds.add(node.jobId);
      }
    }

    const safeTreeNodes = this.walletGuard.filterTreeNodes(
      boundary.treeNodes,
      excludedThreadIds,
      excludedJobIds,
    );

    const canonicalMap = new Map<string, string>();
    const cleanCanonicalObj: Record<string, string> = {};
    const queryThreadIdSet = new Set<string>();

    for (const [alias, canonical] of rawCanonicalEntries) {
      if (excludedThreadIds.has(alias) || excludedThreadIds.has(canonical)) continue;
      canonicalMap.set(alias, canonical);
      cleanCanonicalObj[alias] = canonical;
      queryThreadIdSet.add(alias);
      queryThreadIdSet.add(canonical);
    }

    const cleanResolvedThreadIds: string[] = [];
    for (const threadId of boundary.resolvedThreadIds) {
      if (excludedThreadIds.has(threadId)) continue;
      cleanResolvedThreadIds.push(threadId);
      queryThreadIdSet.add(threadId);
      if (!canonicalMap.has(threadId)) {
        canonicalMap.set(threadId, threadId);
      }
    }
    for (const node of safeTreeNodes) {
      queryThreadIdSet.add(node.threadId);
      if (!canonicalMap.has(node.threadId)) {
        canonicalMap.set(node.threadId, node.threadId);
      }
    }

    const cleanJobIds = boundary.resolvedJobIds.filter(id => !excludedJobIds.has(id));
    const cleanSeedIds = boundary.seedIds.filter(
      id => !excludedThreadIds.has(id) && !excludedJobIds.has(id) && !this.walletGuard.touchesWalletText(id),
    );
    const safeScopeName = this.walletGuard.scrubSafeLabel(boundary.scopeName, null);
    if (boundary.scopeName !== null && safeScopeName === null) {
      throw new TelemetryWalletLeakError('export scopeName');
    }

    const boundarySnapshot: TelemetryBundleBoundarySnapshot = {
      boundaryKind:        boundary.boundaryKind,
      scopeName:           safeScopeName,
      seedIds:             cleanSeedIds,
      resolvedThreadIds:   cleanResolvedThreadIds,
      resolvedJobIds:      cleanJobIds,
      canonicalThreadMap:  cleanCanonicalObj,
      treeNodes:           safeTreeNodes,
      through:             boundary.through,
      throughTranscriptId: boundary.throughTranscriptId,
      throughChatSeq:      boundary.throughChatSeq ?? null,
    };

    const allExcludedIds = new Set<string>([...excludedThreadIds, ...excludedJobIds]);

    return {
      boundarySnapshot,
      canonicalMap,
      queryThreadIds: [...queryThreadIdSet].sort(),
      queryThreadIdSet,
      cleanJobIds,
      excludedThreadIds,
      excludedJobIds,
      allExcludedIds,
    };
  }

  private filterAndMapTranscriptRows(
    rows: readonly TranscriptExportRow[],
    canonicalMap: ReadonlyMap<string, string>,
    excludedThreadIds: ReadonlySet<string>,
    excludedJobIds: ReadonlySet<string>,
    walletCallIdsByThread: ReadonlyMap<string, ReadonlySet<string>>,
  ): ExportedTranscriptEntry[] {
    const out: ExportedTranscriptEntry[] = [];

    for (const row of rows) {
      const canonicalThreadId = canonicalMap.get(row.threadId) ?? row.threadId;
      if (excludedThreadIds.has(row.threadId) || excludedThreadIds.has(canonicalThreadId)) {
        continue;
      }
      if (row.jobId !== null && excludedJobIds.has(row.jobId)) {
        continue;
      }

      const callIds = this.extractTranscriptCallIds(row.rawEvent);
      const threadWalletIds = walletCallIdsByThread.get(row.threadId);
      const canonicalWalletIds = walletCallIdsByThread.get(canonicalThreadId);
      if (
        callIds.some(
          id => this.walletGuard.isWalletCallId(id, threadWalletIds)
            || this.walletGuard.isWalletCallId(id, canonicalWalletIds),
        )
      ) {
        continue;
      }

      const entry: ExportedTranscriptEntry = {
        rowId:             row.rowId,
        threadId:          row.threadId,
        canonicalThreadId,
        jobId:             row.jobId,
        taskIndex:         row.taskIndex,
        agentId:           row.agentId,
        provider:          row.provider,
        model:             row.model,
        eventType:         row.eventType,
        role:              row.role,
        at:                row.at,
        rawEvent:          row.rawEvent,
        rawEventError:     row.rawEventError,
      };

      if (this.walletGuard.touchesWalletText(entry)) {
        continue;
      }
      out.push(entry);
    }

    return out;
  }

  private resolvePromptSnapshotRows(rows: readonly TranscriptExportRow[]): TranscriptExportRow[] {
    const promptRows = rows.map(row => ({ threadId: row.threadId, event: row.rawEvent }));
    const resolvedRows = this.promptSnapshots.resolve(promptRows);
    return rows.map((row, index) => ({
      ...row,
      rawEvent: resolvedRows[index]?.event ?? row.rawEvent,
    }));
  }

  private isCliPromptSnapshotRow(row: TranscriptExportRow): boolean {
    if (row.eventType !== 'prompt_snapshot' || !row.rawEvent || typeof row.rawEvent !== 'object' || Array.isArray(row.rawEvent)) return false;
    const event = row.rawEvent as Record<string, unknown>;
    return event.type === 'prompt_snapshot' && event.snapshotSource === 'cli_event_prompt';
  }

  private filterAndMapChatRows(
    rows: readonly ChatExportRow[],
    canonicalMap: ReadonlyMap<string, string>,
    excludedThreadIds: ReadonlySet<string>,
    walletCallIdsByThread: ReadonlyMap<string, ReadonlySet<string>>,
  ): ExportedChatEntry[] {
    const out: ExportedChatEntry[] = [];

    for (const row of rows) {
      const canonicalThreadId = canonicalMap.get(row.transcriptThreadId)
        ?? canonicalMap.get(row.threadId)
        ?? canonicalMap.get(row.conversationId)
        ?? row.threadId;

      if (
        excludedThreadIds.has(row.threadId)
        || excludedThreadIds.has(row.transcriptThreadId)
        || excludedThreadIds.has(row.conversationId)
        || excludedThreadIds.has(canonicalThreadId)
      ) {
        continue;
      }

      const candidateCallIds = this.extractChatCallIds(row);
      const walletSets: Array<ReadonlySet<string> | undefined> = [
        walletCallIdsByThread.get(row.transcriptThreadId),
        walletCallIdsByThread.get(row.threadId),
        walletCallIdsByThread.get(row.conversationId),
        walletCallIdsByThread.get(canonicalThreadId),
      ];
      if (
        candidateCallIds.some(
          callId => walletSets.some(set => this.walletGuard.isWalletCallId(callId, set)),
        )
      ) {
        continue;
      }

      const entry: ExportedChatEntry = {
        messageId:          row.messageId,
        seq:                row.seq,
        conversationId:     row.conversationId,
        threadId:           row.threadId,
        canonicalThreadId,
        transcriptThreadId: row.transcriptThreadId,
        agentId:            row.agentId,
        role:               row.role,
        kind:               row.kind,
        at:                 row.at,
        content:            row.content,
        toolName:           row.toolName,
        callId:             row.callId,
        toolCalls:          row.toolCalls,
        callJson:           row.callJson,
        toolResult:         row.toolResult,
        toolResultMasked:   row.toolResultMasked,
        model:              row.model,
        status:             row.status,
      };

      if (this.walletGuard.touchesWalletText(entry)) {
        continue;
      }
      out.push(entry);
    }

    return out;
  }

  private serializeJsonBundle(input: {
    readonly exportedAt: string;
    readonly boundarySnapshot: TelemetryBundleBoundarySnapshot;
    readonly scopeManifest: TelemetryExportScopeManifest | null;
    readonly pricingSnapshot: ExportableTelemetryBoundary['pricingContext'];
    readonly outcomeInventory: ExportableTelemetryBoundary['outcomeInventory'];
    readonly summary: SessionSummaryReport;
    readonly cost: SessionCostReport;
    readonly timeline: readonly SessionTimelineEntry[];
    readonly transcriptEntries: readonly ExportedTranscriptEntry[];
    readonly chatEntries: readonly ExportedChatEntry[];
    readonly coverage: TelemetryCoverage;
    readonly excludedIds: ReadonlySet<string>;
    readonly maxBundleBytes: number;
  }): TelemetryExportResult<{ readonly contentDigest: string; readonly serialized: string }> {
    const payloadWithoutDigest = {
      schemaVersion:     TELEMETRY_BUNDLE_SCHEMA_VERSION,
      exportedAt:        input.exportedAt,
      boundary:          input.boundarySnapshot,
      scopeManifest:     input.scopeManifest,
      pricingSnapshot:   input.pricingSnapshot,
      outcomeInventory:  input.outcomeInventory,
      summary:           input.summary,
      cost:              input.cost,
      timeline:          input.timeline,
      transcriptEntries: input.transcriptEntries,
      chatEntries:       input.chatEntries,
      coverage:          input.coverage,
    };

    const canonicalPayload = this.canonicalJsonStringify(payloadWithoutDigest);
    const contentDigest = `sha256:${ createHash('sha256').update(canonicalPayload, 'utf8').digest('hex') }`;

    const document: TelemetryBundleDocument = {
      schemaVersion:     TELEMETRY_BUNDLE_SCHEMA_VERSION,
      exportedAt:        input.exportedAt,
      contentDigest,
      boundary:          input.boundarySnapshot,
      scopeManifest:     input.scopeManifest,
      pricingSnapshot:   input.pricingSnapshot,
      outcomeInventory:  input.outcomeInventory,
      summary:           input.summary,
      cost:              input.cost,
      timeline:          input.timeline,
      transcriptEntries: input.transcriptEntries,
      chatEntries:       input.chatEntries,
      coverage:          input.coverage,
    };

    const serialized = `${ this.canonicalJsonStringify(document) }\n`;
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > input.maxBundleBytes) {
      return this.fail(
        'EXPORT_WRITE_FAILED',
        `Serialized telemetry bundle (${ byteLength } bytes) exceeds maxBundleBytes cap (${ input.maxBundleBytes } bytes); zero bytes were written.`,
        'outputPath',
      );
    }

    // MF-6: Final full-string pre-write wallet leak assertion BEFORE touching disk.
    this.walletGuard.assertNoWalletLeak(serialized, input.excludedIds, 'serialized json telemetry bundle');

    return {
      ok:   true,
      data: { contentDigest, serialized },
    };
  }

  private serializeNdjsonBundle(input: {
    readonly exportedAt: string;
    readonly boundarySnapshot: TelemetryBundleBoundarySnapshot;
    readonly scopeManifest: TelemetryExportScopeManifest | null;
    readonly pricingSnapshot: ExportableTelemetryBoundary['pricingContext'];
    readonly outcomeInventory: ExportableTelemetryBoundary['outcomeInventory'];
    readonly summary: SessionSummaryReport;
    readonly cost: SessionCostReport;
    readonly timeline: readonly SessionTimelineEntry[];
    readonly transcriptEntries: readonly ExportedTranscriptEntry[];
    readonly chatEntries: readonly ExportedChatEntry[];
    readonly counts: TelemetryExportCounts;
    readonly coverage: TelemetryCoverage;
    readonly excludedIds: ReadonlySet<string>;
    readonly maxBundleBytes: number;
  }): TelemetryExportResult<{ readonly contentDigest: string; readonly lines: readonly string[] }> {
    const bodyRecords: TelemetryBundleNdjsonRecord[] = [
      {
        recordType:       'header',
        schemaVersion:    TELEMETRY_BUNDLE_SCHEMA_VERSION,
        exportedAt:       input.exportedAt,
        boundary:         input.boundarySnapshot,
        scopeManifest:    input.scopeManifest,
        pricingSnapshot:  input.pricingSnapshot,
        outcomeInventory: input.outcomeInventory,
      },
      {
        recordType: 'summary',
        data:       input.summary,
      },
      {
        recordType: 'cost',
        data:       input.cost,
      },
    ];

    for (let i = 0; i < input.timeline.length; i++) {
      bodyRecords.push({ recordType: 'timeline_entry', index: i, data: input.timeline[i] });
    }
    for (let i = 0; i < input.transcriptEntries.length; i++) {
      bodyRecords.push({ recordType: 'transcript_entry', index: i, data: input.transcriptEntries[i] });
    }
    for (let i = 0; i < input.chatEntries.length; i++) {
      bodyRecords.push({ recordType: 'chat_entry', index: i, data: input.chatEntries[i] });
    }

    const lines: string[] = [];
    const hasher = createHash('sha256');
    let totalBytes = 0;

    for (const record of bodyRecords) {
      const line = `${ this.canonicalJsonStringify(record) }\n`;
      // MF-6: Assert every NDJSON line is wallet-clean BEFORE any disk write.
      this.walletGuard.assertNoWalletLeak(line, input.excludedIds, `serialized ndjson ${ record.recordType }`);
      const lineBytes = Buffer.byteLength(line, 'utf8');
      totalBytes += lineBytes;
      if (totalBytes > input.maxBundleBytes) {
        return this.fail(
          'EXPORT_WRITE_FAILED',
          `Serialized NDJSON telemetry bundle exceeds maxBundleBytes cap (${ input.maxBundleBytes } bytes); zero bytes were written.`,
          'outputPath',
        );
      }
      hasher.update(line, 'utf8');
      lines.push(line);
    }

    const contentDigest = `sha256:${ hasher.digest('hex') }`;
    const footer: TelemetryBundleNdjsonFooterRecord = {
      recordType:    'footer',
      schemaVersion: TELEMETRY_BUNDLE_SCHEMA_VERSION,
      contentDigest,
      counts:        input.counts,
      coverage:      input.coverage,
    };
    const footerLine = `${ this.canonicalJsonStringify(footer) }\n`;
    this.walletGuard.assertNoWalletLeak(footerLine, input.excludedIds, 'serialized ndjson footer');

    totalBytes += Buffer.byteLength(footerLine, 'utf8');
    if (totalBytes > input.maxBundleBytes) {
      return this.fail(
        'EXPORT_WRITE_FAILED',
        `Serialized NDJSON telemetry bundle exceeds maxBundleBytes cap (${ input.maxBundleBytes } bytes); zero bytes were written.`,
        'outputPath',
      );
    }
    lines.push(footerLine);

    return {
      ok:   true,
      data: { contentDigest, lines },
    };
  }

  /**
   * Produces canonical single-line UTF-8 JSON with lexicographically sorted
   * object keys so identical snapshots yield byte-identical payloads and hashes.
   */
  private canonicalJsonStringify(value: unknown): string {
    const visited = new WeakSet<object>();
    const normalized = this.canonicalizeValue(value, visited);
    return JSON.stringify(normalized);
  }

  private canonicalizeValue(value: unknown, visited: WeakSet<object>): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object') return value;

    const maybeToJson = value as { toJSON?: () => unknown };
    if (typeof maybeToJson.toJSON === 'function') {
      return this.canonicalizeValue(maybeToJson.toJSON(), visited);
    }

    if (visited.has(value)) {
      return '[Circular]';
    }
    visited.add(value);

    try {
      if (Array.isArray(value)) {
        return value.map(item => {
          const next = this.canonicalizeValue(item, visited);
          return next === undefined ? null : next;
        });
      }

      const record = value as Record<string, unknown>;
      const sortedKeys = Object.keys(record).sort();
      const out: Record<string, unknown> = {};
      for (const key of sortedKeys) {
        const child = record[key];
        if (child === undefined || typeof child === 'function' || typeof child === 'symbol') {
          continue;
        }
        const normalizedChild = this.canonicalizeValue(child, visited);
        if (normalizedChild !== undefined) {
          out[key] = normalizedChild;
        }
      }
      return out;
    } finally {
      visited.delete(value);
    }
  }

  private extractTranscriptCallIds(rawEvent: unknown): string[] {
    const ids: string[] = [];
    const rec = this.asRecord(rawEvent);
    if (!rec) return ids;

    for (const key of ['toolCallId', 'tool_call_id', 'call_id']) {
      if (typeof rec[key] === 'string' && rec[key]) {
        ids.push(rec[key] as string);
      }
    }

    const ev = this.asRecord(rec.event);
    if (!ev) return ids;

    const item = this.asRecord(ev.item);
    if (item) {
      if (typeof item.id === 'string' && item.id) ids.push(item.id);
      if (typeof item.call_id === 'string' && item.call_id) ids.push(item.call_id);
    }

    const message = this.asRecord(ev.message);
    if (message && Array.isArray(message.content)) {
      for (const block of message.content) {
        const blk = this.asRecord(block);
        if (!blk) continue;
        if (typeof blk.id === 'string' && blk.id) ids.push(blk.id);
        if (typeof blk.tool_use_id === 'string' && blk.tool_use_id) ids.push(blk.tool_use_id);
      }
    }

    return ids;
  }

  private extractChatCallIds(row: ChatExportRow): string[] {
    const ids: string[] = [];
    if (typeof row.callId === 'string' && row.callId) {
      ids.push(row.callId);
    }
    const callObj = this.asRecord(row.callJson);
    if (callObj && typeof callObj.id === 'string' && callObj.id) {
      ids.push(callObj.id);
    }
    if (Array.isArray(row.toolCalls)) {
      for (const item of row.toolCalls) {
        const rec = this.asRecord(item);
        if (rec && typeof rec.id === 'string' && rec.id) {
          ids.push(rec.id);
        }
      }
    }
    return ids;
  }

  private mergeWalletCallIds(
    target: Map<string, Set<string>>,
    incoming: ReadonlyMap<string, ReadonlySet<string>>,
  ): void {
    for (const [key, ids] of incoming.entries()) {
      if (ids.size === 0) continue;
      let existing = target.get(key);
      if (!existing) {
        existing = new Set<string>();
        target.set(key, existing);
      }
      for (const id of ids) {
        existing.add(id);
      }
    }
  }

  private extendCanonicalMapWithChatRows(
    baseCanonicalMap: ReadonlyMap<string, string>,
    chatRows: readonly ChatExportRow[],
  ): Map<string, string> {
    const extended = new Map<string, string>(baseCanonicalMap);
    for (const row of chatRows) {
      const canonical = extended.get(row.transcriptThreadId)
        ?? extended.get(row.threadId)
        ?? extended.get(row.conversationId)
        ?? (row.transcriptThreadId || row.threadId || row.conversationId);
      if (!canonical) continue;
      if (row.conversationId && !extended.has(row.conversationId)) {
        extended.set(row.conversationId, canonical);
      }
      if (row.threadId && !extended.has(row.threadId)) {
        extended.set(row.threadId, canonical);
      }
      if (row.transcriptThreadId && !extended.has(row.transcriptThreadId)) {
        extended.set(row.transcriptThreadId, canonical);
      }
    }
    return extended;
  }

  /**
   * Merges `wallet_call_ids` across every alias sharing a canonical thread ID
   * (mirroring `SessionTimelineNormalizer.buildCanonicalWalletMap`), indexing
   * the shared Set under the raw threadId, canonicalThreadId, and every alias
   * mapped to that canonical thread.
   */
  private buildCanonicalWalletMap(
    rawMap: ReadonlyMap<string, ReadonlySet<string>>,
    canonicalMap: ReadonlyMap<string, string>,
  ): Map<string, ReadonlySet<string>> {
    const aliasesByCanonical = new Map<string, Set<string>>();
    for (const [alias, canonical] of canonicalMap.entries()) {
      let group = aliasesByCanonical.get(canonical);
      if (!group) {
        group = new Set<string>([canonical]);
        aliasesByCanonical.set(canonical, group);
      }
      group.add(alias);
    }

    const mergedByCanonical = new Map<string, Set<string>>();
    for (const [threadId, ids] of rawMap.entries()) {
      if (ids.size === 0) continue;
      const canonical = canonicalMap.get(threadId) ?? threadId;
      let shared = mergedByCanonical.get(canonical);
      if (!shared) {
        shared = new Set<string>();
        mergedByCanonical.set(canonical, shared);
      }
      for (const id of ids) {
        shared.add(id);
      }
      let group = aliasesByCanonical.get(canonical);
      if (!group) {
        group = new Set<string>([canonical]);
        aliasesByCanonical.set(canonical, group);
      }
      group.add(threadId);
    }

    const canonicalized = new Map<string, ReadonlySet<string>>();
    for (const [canonical, sharedIds] of mergedByCanonical.entries()) {
      canonicalized.set(canonical, sharedIds);
      const aliases = aliasesByCanonical.get(canonical);
      if (aliases) {
        for (const alias of aliases) {
          canonicalized.set(alias, sharedIds);
        }
      }
    }
    return canonicalized;
  }

  private collectExtraConversationIds(
    chatRows: readonly ChatExportRow[],
    knownThreadIds: ReadonlySet<string>,
  ): string[] {
    const extras = new Set<string>();
    for (const row of chatRows) {
      if (row.conversationId && !knownThreadIds.has(row.conversationId)) {
        extras.add(row.conversationId);
      }
      if (row.transcriptThreadId && !knownThreadIds.has(row.transcriptThreadId)) {
        extras.add(row.transcriptThreadId);
      }
      if (row.threadId && !knownThreadIds.has(row.threadId)) {
        extras.add(row.threadId);
      }
    }
    return [...extras].sort();
  }

  private validateOptions(request: TelemetryExportRequest): TelemetryExportResult<ValidatedExportOptions> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return this.fail('INVALID_OPTION', 'Export request must be a JSON object.', null);
    }

    const format = request.format ?? 'json';
    if (format !== 'json' && format !== 'ndjson') {
      return this.fail('INVALID_OPTION', 'Export "format" must be either "json" or "ndjson".', 'format');
    }

    if (request.includeInputs !== undefined && typeof request.includeInputs !== 'boolean') {
      return this.fail('INVALID_OPTION', '"includeInputs" must be a boolean.', 'includeInputs');
    }
    if (request.includeOutputs !== undefined && typeof request.includeOutputs !== 'boolean') {
      return this.fail('INVALID_OPTION', '"includeOutputs" must be a boolean.', 'includeOutputs');
    }

    const outputLimit = this.validateOptionalPositiveInt(
      request.outputLimit,
      'outputLimit',
      this.limits.defaultOutputLimit,
    );
    if (!outputLimit.ok) return outputLimit;

    const maxTimelinePages = this.validateOptionalPositiveInt(
      request.maxTimelinePages,
      'maxTimelinePages',
      this.limits.maxTimelinePages,
    );
    if (!maxTimelinePages.ok) return maxTimelinePages;

    const maxTimelineEntries = this.validateOptionalPositiveInt(
      request.maxTimelineEntries,
      'maxTimelineEntries',
      this.limits.maxTimelineEntries,
    );
    if (!maxTimelineEntries.ok) return maxTimelineEntries;

    const maxTranscriptRows = this.validateOptionalPositiveInt(
      request.maxTranscriptRows,
      'maxTranscriptRows',
      this.limits.maxTranscriptRows,
    );
    if (!maxTranscriptRows.ok) return maxTranscriptRows;

    const maxChatRows = this.validateOptionalPositiveInt(
      request.maxChatRows,
      'maxChatRows',
      this.limits.maxChatRows,
    );
    if (!maxChatRows.ok) return maxChatRows;

    const maxBundleBytes = this.validateOptionalPositiveInt(
      request.maxBundleBytes,
      'maxBundleBytes',
      this.limits.maxBundleBytes,
    );
    if (!maxBundleBytes.ok) return maxBundleBytes;

    const timeoutMs = this.validateOptionalPositiveInt(
      request.timeoutMs,
      'timeoutMs',
      this.limits.statementTimeoutMs,
    );
    if (!timeoutMs.ok) return timeoutMs;

    return {
      ok:   true,
      data: {
        outputPath:         request.outputPath,
        format,
        includeInputs:      request.includeInputs ?? false,
        includeOutputs:     request.includeOutputs ?? false,
        outputLimit:        outputLimit.data,
        maxTimelinePages:   maxTimelinePages.data,
        maxTimelineEntries: maxTimelineEntries.data,
        maxTranscriptRows:  maxTranscriptRows.data,
        maxChatRows:        maxChatRows.data,
        maxBundleBytes:     maxBundleBytes.data,
        timeoutMs:          timeoutMs.data,
      },
    };
  }

  private validateOptionalPositiveInt(
    raw: unknown,
    field: string,
    fallback: number,
  ): TelemetryExportResult<number> {
    if (raw === undefined) return { ok: true, data: fallback };
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 1) {
      return this.fail('INVALID_OPTION', `"${ field }" must be a positive integer.`, field);
    }
    return { ok: true, data: raw };
  }

  private cloneCoverage(base: TelemetryCoverage): TelemetryCoverage {
    return {
      complete:        base.complete,
      truncated:       base.truncated,
      capsHit:         [...base.capsHit],
      scannedRows:     base.scannedRows,
      threadCount:     base.threadCount,
      threadCap:       base.threadCap,
      depthCap:        base.depthCap,
      rowCap:          base.rowCap,
      timedOutSources: [...base.timedOutSources],
      fallbackThreads: [...base.fallbackThreads],
      notes:           [...base.notes],
    };
  }

  private mergeCoverage(target: TelemetryCoverage, incoming: TelemetryCoverage, baseScannedRows = 0): void {
    if (!incoming.complete) target.complete = false;
    if (incoming.truncated) target.truncated = true;
    target.scannedRows += Math.max(0, incoming.scannedRows - baseScannedRows);
    for (const cap of incoming.capsHit) this.addUnique(target.capsHit, cap);
    for (const src of incoming.timedOutSources) this.addUnique(target.timedOutSources, src);
    for (const threadId of incoming.fallbackThreads) this.addUnique(target.fallbackThreads, threadId);
    for (const note of incoming.notes) this.addUnique(target.notes, note);
  }

  private recordTimeout(coverage: TelemetryCoverage, sourceName: string): void {
    coverage.complete = false;
    if (!coverage.timedOutSources.includes(sourceName)) {
      coverage.timedOutSources.push(sourceName);
      this.addUnique(
        coverage.notes,
        `Query timed out while reading ${ sourceName }; exported bundle may be partial.`,
      );
    }
  }

  private addUnique(list: string[], value: string): void {
    if (!list.includes(value)) list.push(value);
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  }

  private fail(
    code: TelemetryExportErrorCode,
    message: string,
    field: string | null,
  ): TelemetryExportResult<never> {
    return { ok: false, error: { code, message, field } };
  }
}
