// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  SessionTelemetryRepository,
  type JobLifecycleTelemetryRow,
  type SingleChatRow,
  type SingleClaudeCompanionResult,
  type SingleTranscriptRow,
} from '../../database/models/SessionTelemetryRepository';
import { ToolCallOutcomeClassifier } from '../ToolCallOutcomeClassifier';
import {
  SessionTimelineNormalizer,
  type JobLifecyclePhase,
} from './SessionTimelineNormalizer';
import type {
  SessionActionDetailReport,
  TelemetryActionRequest,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryOutcomeState,
  TelemetryResult,
  Utf8TruncationResult,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';
import { Utf8ByteTruncator } from './Utf8ByteTruncator';

export interface SessionActionDetailOptions {
  readonly timeoutMs?: number;
}

interface ThreadWalletVerification {
  readonly walletSealed: boolean;
  readonly walletCallIds: ReadonlySet<string>;
  readonly aliases: ReadonlySet<string>;
}

/**
 * Inspects a single action identified by deterministic `actionId`
 * (`v1:<source>:<rowId>:<subIndex>:<canonicalThreadId>`), using direct PK
 * lookups and targeted `idx_agent_transcript_cli_tools` companion pairing.
 *
 * Enforces T3/T4 (explicit `includeInputs`/`includeOutputs` flags, UTF-8 byte
 * truncation via `Utf8ByteTruncator`, honest `no_result_recorded` /
 * `result_not_stored` on unpaired/truncated calls) and T9 (identical generic
 * `NOT_FOUND` response for nonexistent, out-of-boundary, or wallet-sealed
 * actions with zero existence leak).
 */
export class SessionActionDetailService {
  private static readonly DEFAULT_TIMEOUT_MS = 5_000;
  private static readonly MAX_ERROR_CHARS = 400;
  private static readonly DIGITS_RE = /^\d+$/;
  private static readonly ISO_8601_UTC_OR_OFFSET_RE =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

  private static readonly NOT_FOUND_ERROR = Object.freeze({
    code:    'NOT_FOUND' as const,
    message: 'No matching action was found.',
    field:   'actionId',
  });

  constructor(
    private readonly repository: SessionTelemetryRepository = new SessionTelemetryRepository(),
    private readonly normalizer: SessionTimelineNormalizer = new SessionTimelineNormalizer(),
    private readonly outcomeClassifier: ToolCallOutcomeClassifier = new ToolCallOutcomeClassifier(),
    private readonly truncator: Utf8ByteTruncator = new Utf8ByteTruncator(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly clock: () => Date = () => new Date(),
  ) {}

  /**
   * Fetches full bounded detail for one action. Returns a generic `NOT_FOUND`
   * error when the action does not exist, falls outside `boundary` / `through`,
   * or belongs to a crypto-wallet-sealed thread or call.
   */
  async getActionDetail(
    request: TelemetryActionRequest,
    boundary: TelemetryBoundary | null = null,
    options: SessionActionDetailOptions = {},
  ): Promise<TelemetryResult<SessionActionDetailReport>> {
    const { parsedActionId } = request;
    const timeoutMs = this.clampPositiveInt(options.timeoutMs, SessionActionDetailService.DEFAULT_TIMEOUT_MS);
    const outputLimit = Math.max(1, Math.floor(request.outputLimit));
    const effectiveThrough = boundary?.through ?? request.through ?? this.clock().toISOString();
    const effectiveThroughMs = Date.parse(effectiveThrough);
    const effectiveThroughTranscriptId = boundary?.throughTranscriptId ?? null;
    const walletPattern = this.walletGuard.originPatternSource();

    // Immediate zero-leak check on action coordinates themselves.
    if (this.walletGuard.touchesWalletText([parsedActionId.rowId, parsedActionId.canonicalThreadId])) {
      return this.notFound();
    }

    if (boundary && !this.isActionInBoundary(parsedActionId, boundary)) {
      return this.notFound();
    }

    const coverage = this.initCoverage(boundary);

    if (parsedActionId.source === 'transcript') {
      return this.inspectTranscriptAction({
        request,
        boundary,
        effectiveThrough,
        effectiveThroughMs,
        effectiveThroughTranscriptId,
        walletPattern,
        outputLimit,
        timeoutMs,
        coverage,
      });
    }

    if (parsedActionId.source === 'chat') {
      return this.inspectChatAction({
        request,
        boundary,
        effectiveThrough,
        effectiveThroughMs,
        walletPattern,
        outputLimit,
        timeoutMs,
        coverage,
      });
    }

    return this.inspectJobAction({
      request,
      boundary,
      effectiveThrough,
      effectiveThroughMs,
      walletPattern,
      outputLimit,
      timeoutMs,
      coverage,
    });
  }

  private async inspectTranscriptAction(params: {
    readonly request: TelemetryActionRequest;
    readonly boundary: TelemetryBoundary | null;
    readonly effectiveThrough: string;
    readonly effectiveThroughMs: number;
    readonly effectiveThroughTranscriptId: string | null;
    readonly walletPattern: string;
    readonly outputLimit: number;
    readonly timeoutMs: number;
    readonly coverage: TelemetryCoverage;
  }): Promise<TelemetryResult<SessionActionDetailReport>> {
    const { request, boundary, effectiveThrough, effectiveThroughMs, effectiveThroughTranscriptId, walletPattern, outputLimit, timeoutMs, coverage } = params;
    const { rowId, subIndex, canonicalThreadId } = request.parsedActionId;

    const row = await this.repository.fetchTranscriptRowById(
      rowId,
      effectiveThrough,
      effectiveThroughTranscriptId,
      timeoutMs,
    );
    if (!row) return this.notFound();
    coverage.scannedRows += 1;

    if (!this.isTimestampWithinCutoff(row.at, effectiveThroughMs, effectiveThrough)) {
      return this.notFound();
    }

    const walletCheck = await this.verifyThreadWalletStatus(
      [row.threadId, canonicalThreadId],
      row.jobId ? [row.jobId] : [],
      effectiveThrough,
      walletPattern,
      timeoutMs,
    );
    if (walletCheck.walletSealed) return this.notFound();

    if (!this.matchesCanonicalThread(row.threadId, canonicalThreadId, boundary, walletCheck.aliases)) {
      return this.notFound();
    }

    const raw = this.asRecord(row.rawEvent);
    if (!raw) return this.notFound();
    if (this.walletGuard.touchesWalletText(raw)) return this.notFound();

    const walletMap = this.buildWalletCallMap([row.threadId, canonicalThreadId], walletCheck.walletCallIds);
    const eventType = row.eventType ?? '';

    if (eventType === 'tool_call') {
      if (subIndex !== 0) return this.notFound();
      return this.buildTranscriptToolCallDetail(row, raw, request, canonicalThreadId, outputLimit, walletMap, coverage);
    }

    if (eventType === 'cli_event') {
      return this.buildCliEventDetail({
        row,
        raw,
        request,
        canonicalThreadId,
        effectiveThrough,
        effectiveThroughTranscriptId,
        outputLimit,
        timeoutMs,
        walletMap,
        coverage,
      });
    }

    if (eventType === 'message' || eventType === 'graph_started' || eventType === 'graph_completed' || eventType === 'graph_aborted') {
      if (subIndex !== 0) return this.notFound();
      return this.buildTranscriptNonToolDetail(row, raw, eventType, request, canonicalThreadId, outputLimit, walletMap, coverage);
    }

    return this.notFound();
  }

  private buildTranscriptToolCallDetail(
    row: SingleTranscriptRow,
    raw: Record<string, unknown>,
    request: TelemetryActionRequest,
    canonicalThreadId: string,
    outputLimit: number,
    walletMap: ReadonlyMap<string, ReadonlySet<string>>,
    coverage: TelemetryCoverage,
  ): TelemetryResult<SessionActionDetailReport> {
    const toolName = this.cleanToolName(typeof raw.toolName === 'string' ? raw.toolName : null);
    const callId = typeof raw.toolCallId === 'string' && raw.toolCallId.trim().length > 0 ? raw.toolCallId.trim() : null;
    if (this.isWalletCall(callId, row.threadId, canonicalThreadId, walletMap)) {
      return this.notFound();
    }

    const storage = this.asRecord(raw._transcript_storage);
    const hasResult = raw.result !== undefined && raw.result !== null;
    let outcome: TelemetryOutcomeState;
    if (storage?.truncated === true && !hasResult) {
      outcome = 'result_not_stored';
    } else if (hasResult && this.outcomeClassifier.isFailed(raw.result)) {
      outcome = 'failed';
    } else if (hasResult) {
      outcome = 'worked';
    } else {
      outcome = 'no_result_recorded';
    }

    const args = request.includeInputs && raw.args !== undefined && raw.args !== null
      ? this.truncatePayload(raw.args, outputLimit)
      : null;
    const result = request.includeOutputs && hasResult
      ? this.truncatePayload(raw.result, outputLimit)
      : null;
    const rawPayload = request.includeInputs && request.includeOutputs
      ? this.truncatePayload(raw, outputLimit)
      : null;

    const resultRecord = this.asRecord(raw.result);
    const error = outcome === 'failed'
      ? this.extractErrorText(resultRecord?.error ?? raw.error)
      : null;

    const detail: SessionActionDetailReport = {
      actionId:          request.actionId,
      source:            'transcript',
      rowId:             row.rowId,
      subIndex:          0,
      threadId:          row.threadId,
      canonicalThreadId,
      jobId:             row.jobId,
      agentId:           row.agentId,
      provider:          row.provider,
      at:                row.at,
      kind:              'tool_call',
      toolName,
      callId,
      outcome,
      summary:           this.formatToolDetailSummary(toolName, outcome),
      error,
      args,
      result,
      rawPayload,
      outputLimit,
      coverage,
    };

    return this.finalizeDetail(detail, walletMap);
  }

  private async buildCliEventDetail(params: {
    readonly row: SingleTranscriptRow;
    readonly raw: Record<string, unknown>;
    readonly request: TelemetryActionRequest;
    readonly canonicalThreadId: string;
    readonly effectiveThrough: string;
    readonly effectiveThroughTranscriptId: string | null;
    readonly outputLimit: number;
    readonly timeoutMs: number;
    readonly walletMap: ReadonlyMap<string, ReadonlySet<string>>;
    readonly coverage: TelemetryCoverage;
  }): Promise<TelemetryResult<SessionActionDetailReport>> {
    const { row, raw, request, canonicalThreadId, effectiveThrough, effectiveThroughTranscriptId, outputLimit, timeoutMs, walletMap, coverage } = params;
    const ev = this.asRecord(raw.event);
    if (!ev || typeof ev.type !== 'string') return this.notFound();

    const subIndex = request.parsedActionId.subIndex;

    // Case 1: Claude assistant tool_use block at content[subIndex].
    if (ev.type === 'assistant') {
      const message = this.asRecord(ev.message);
      const content = Array.isArray(message?.content) ? message.content : null;
      if (!content || subIndex < 0 || subIndex >= content.length) return this.notFound();
      const block = this.asRecord(content[subIndex]);
      if (!block || block.type !== 'tool_use') return this.notFound();

      const toolName = this.cleanToolName(typeof block.name === 'string' ? block.name : null);
      const callId = typeof block.id === 'string' && block.id.trim().length > 0 ? block.id.trim() : null;
      if (this.isWalletCall(callId, row.threadId, canonicalThreadId, walletMap)) {
        return this.notFound();
      }

      let companion: SingleClaudeCompanionResult | null = null;
      if (callId) {
        try {
          companion = await this.repository.fetchClaudeCompanionResult(
            row.threadId,
            callId,
            row.at,
            effectiveThrough,
            effectiveThroughTranscriptId,
            timeoutMs,
          );
          if (companion) coverage.scannedRows += 1;
        } catch (err) {
          if (this.isTimeoutError(err)) {
            this.recordTimeout(coverage, 'claude_companion_result');
          } else {
            throw err;
          }
        }
      }
      if (companion && this.walletGuard.touchesWalletText(companion.content)) {
        return this.notFound();
      }

      const outcome: TelemetryOutcomeState = companion
        ? (companion.isError ? 'failed' : 'worked')
        : 'no_result_recorded';
      const args = request.includeInputs && block.input !== undefined
        ? this.truncatePayload(block.input, outputLimit)
        : null;
      const result = request.includeOutputs && companion && companion.content !== null
        ? this.truncator.truncate(companion.content, outputLimit)
        : null;
      const rawPayload = request.includeInputs && request.includeOutputs
        ? this.truncatePayload({ toolUse: block, toolResult: companion }, outputLimit)
        : null;
      const error = companion?.isError ? this.extractErrorText(companion.content) : null;

      const detail: SessionActionDetailReport = {
        actionId:          request.actionId,
        source:            'transcript',
        rowId:             row.rowId,
        subIndex,
        threadId:          row.threadId,
        canonicalThreadId,
        jobId:             row.jobId,
        agentId:           row.agentId,
        provider:          row.provider,
        at:                row.at,
        kind:              'tool_call',
        toolName,
        callId,
        outcome,
        summary:           this.formatToolDetailSummary(toolName, outcome),
        error,
        args,
        result,
        rawPayload,
        outputLimit,
        coverage,
      };

      return this.finalizeDetail(detail, walletMap);
    }

    // Case 2: Codex item.started / item.completed.
    if (ev.type === 'item.started' || ev.type === 'item.completed') {
      if (subIndex !== 0) return this.notFound();
      const item = this.asRecord(ev.item);
      if (!item || typeof item.type !== 'string') return this.notFound();

      const toolName = this.extractCodexToolName(item);
      const callId = this.extractCodexCallId(item);
      if (this.isWalletCall(callId, row.threadId, canonicalThreadId, walletMap)) {
        return this.notFound();
      }

      let effectiveItem = item;
      let hasResult = ev.type === 'item.completed';

      if (!hasResult && callId) {
        try {
          const completed = await this.repository.fetchCodexCompanionCompletion(
            row.threadId,
            callId,
            row.at,
            effectiveThrough,
            effectiveThroughTranscriptId,
            timeoutMs,
          );
          if (completed) {
            if (this.walletGuard.touchesWalletText(completed.item)) {
              return this.notFound();
            }
            coverage.scannedRows += 1;
            effectiveItem = completed.item;
            hasResult = true;
          }
        } catch (err) {
          if (this.isTimeoutError(err)) {
            this.recordTimeout(coverage, 'codex_companion_completion');
          } else {
            throw err;
          }
        }
      }

      const outcomeProbe = {
        status:    effectiveItem.status,
        exit_code: effectiveItem.exit_code,
        error:     effectiveItem.error,
      };
      const isFailed = this.outcomeClassifier.isFailed(outcomeProbe);
      let outcome: TelemetryOutcomeState;
      if (hasResult) {
        outcome = isFailed ? 'failed' : 'worked';
      } else {
        outcome = isFailed ? 'failed' : 'no_result_recorded';
      }

      const codexArgs = this.extractCodexArgs(effectiveItem);
      const codexResult = hasResult
        ? (effectiveItem.result ?? effectiveItem.aggregated_output ?? effectiveItem.output ?? effectiveItem.error ?? null)
        : null;

      const args = request.includeInputs && codexArgs !== null
        ? this.truncatePayload(codexArgs, outputLimit)
        : null;
      const result = request.includeOutputs && hasResult && codexResult !== null
        ? this.truncatePayload(codexResult, outputLimit)
        : null;
      const rawPayload = request.includeInputs && request.includeOutputs
        ? this.truncatePayload(effectiveItem, outputLimit)
        : null;
      const error = outcome === 'failed'
        ? this.extractErrorText(effectiveItem.error ?? effectiveItem.aggregated_output ?? effectiveItem.output)
        : null;

      const detail: SessionActionDetailReport = {
        actionId:          request.actionId,
        source:            'transcript',
        rowId:             row.rowId,
        subIndex:          0,
        threadId:          row.threadId,
        canonicalThreadId,
        jobId:             row.jobId,
        agentId:           row.agentId,
        provider:          row.provider,
        at:                row.at,
        kind:              'tool_call',
        toolName,
        callId,
        outcome,
        summary:           this.formatToolDetailSummary(toolName, outcome),
        error,
        args,
        result,
        rawPayload,
        outputLimit,
        coverage,
      };

      return this.finalizeDetail(detail, walletMap);
    }

    return this.notFound();
  }

  private buildTranscriptNonToolDetail(
    row: SingleTranscriptRow,
    raw: Record<string, unknown>,
    eventType: string,
    request: TelemetryActionRequest,
    canonicalThreadId: string,
    outputLimit: number,
    walletMap: ReadonlyMap<string, ReadonlySet<string>>,
    coverage: TelemetryCoverage,
  ): TelemetryResult<SessionActionDetailReport> {
    const isMessage = eventType === 'message';
    const roleLabel = row.role?.trim() || 'unknown';
    const summary = isMessage
      ? `${ roleLabel } message`
      : this.formatGraphDetailSummary(eventType, raw);
    const error = eventType === 'graph_aborted'
      ? this.extractErrorText(raw.error ?? raw.reason)
      : null;

    const messageContent = isMessage ? raw.content : null;
    const result = isMessage && request.includeOutputs && messageContent !== undefined && messageContent !== null
      ? this.truncatePayload(messageContent, outputLimit)
      : null;
    const rawPayload = request.includeInputs && request.includeOutputs
      ? this.truncatePayload(raw, outputLimit)
      : null;

    const detail: SessionActionDetailReport = {
      actionId:          request.actionId,
      source:            'transcript',
      rowId:             row.rowId,
      subIndex:          0,
      threadId:          row.threadId,
      canonicalThreadId,
      jobId:             row.jobId,
      agentId:           row.agentId,
      provider:          row.provider,
      at:                row.at,
      kind:              eventType,
      toolName:          null,
      callId:            null,
      outcome:           null,
      summary,
      error,
      args:              null,
      result,
      rawPayload,
      outputLimit,
      coverage,
    };

    return this.finalizeDetail(detail, walletMap);
  }

  private async inspectChatAction(params: {
    readonly request: TelemetryActionRequest;
    readonly boundary: TelemetryBoundary | null;
    readonly effectiveThrough: string;
    readonly effectiveThroughMs: number;
    readonly walletPattern: string;
    readonly outputLimit: number;
    readonly timeoutMs: number;
    readonly coverage: TelemetryCoverage;
  }): Promise<TelemetryResult<SessionActionDetailReport>> {
    const { request, boundary, effectiveThrough, effectiveThroughMs, walletPattern, outputLimit, timeoutMs, coverage } = params;
    const { rowId, subIndex, canonicalThreadId } = request.parsedActionId;
    if (subIndex !== 0) return this.notFound();

    const row = await this.repository.fetchChatRowById(
      rowId,
      canonicalThreadId,
      effectiveThrough,
      walletPattern,
      timeoutMs,
      boundary?.throughChatSeq ?? null,
      boundary?.boundaryKind === 'frozen_scope',
    );
    if (!row) return this.notFound();
    coverage.scannedRows += 1;

    const maxChatSeq = this.parseBigInt(boundary?.throughChatSeq);
    const rowSeq = this.parseBigInt(row.seq);
    if (maxChatSeq !== null && rowSeq !== null && rowSeq > maxChatSeq) {
      return this.notFound();
    }

    if (!this.isTimestampWithinCutoff(row.at, effectiveThroughMs, effectiveThrough)) {
      return this.notFound();
    }

    const threadCandidates = [row.threadId, row.transcriptThreadId, row.conversationId, canonicalThreadId];
    const walletCheck = await this.verifyThreadWalletStatus(
      threadCandidates,
      [],
      effectiveThrough,
      walletPattern,
      timeoutMs,
    );
    if (walletCheck.walletSealed) return this.notFound();

    const matchesThread = this.matchesCanonicalThread(row.threadId, canonicalThreadId, boundary, walletCheck.aliases)
      || this.matchesCanonicalThread(row.transcriptThreadId, canonicalThreadId, boundary, walletCheck.aliases)
      || this.matchesCanonicalThread(row.conversationId, canonicalThreadId, boundary, walletCheck.aliases);
    if (!matchesThread) return this.notFound();
    if (this.walletGuard.touchesWalletText([row.toolName, row.callJson, row.toolResult, row.content])) {
      return this.notFound();
    }

    const walletMap = this.buildWalletCallMap(threadCandidates, walletCheck.walletCallIds);
    return this.buildChatDetail(row, request, canonicalThreadId, outputLimit, walletMap, coverage);
  }

  private buildChatDetail(
    row: SingleChatRow,
    request: TelemetryActionRequest,
    canonicalThreadId: string,
    outputLimit: number,
    walletMap: ReadonlyMap<string, ReadonlySet<string>>,
    coverage: TelemetryCoverage,
  ): TelemetryResult<SessionActionDetailReport> {
    if (row.toolName !== null) {
      if (this.isWalletCall(row.callId, row.threadId, canonicalThreadId, walletMap)) return this.notFound();
      if (this.isWalletCall(row.callId, row.transcriptThreadId, canonicalThreadId, walletMap)) return this.notFound();

      const toolName = this.cleanToolName(row.toolName);
      const callRecord = this.asRecord(row.callJson);
      const callFn = this.asRecord(callRecord?.function);
      const rawArgs = callRecord?.arguments ?? callFn?.arguments ?? callRecord?.input ?? callRecord?.args ?? null;
      const toolResultRecord = this.asRecord(row.toolResult);

      let hasResult = false;
      if (toolResultRecord) {
        const status = typeof toolResultRecord.status === 'string' ? toolResultRecord.status : '';
        const hasOutput = toolResultRecord.output !== undefined && toolResultRecord.output !== null;
        const hasError = typeof toolResultRecord.error === 'string' && toolResultRecord.error.trim().length > 0;
        hasResult = status !== 'running' && (hasOutput || hasError);
      } else {
        hasResult = row.content !== null;
      }

      const isFailed = toolResultRecord ? this.outcomeClassifier.isFailed(toolResultRecord) : false;
      const outcome: TelemetryOutcomeState = isFailed
        ? 'failed'
        : (hasResult ? 'worked' : 'no_result_recorded');

      const rawResult = hasResult
        ? (toolResultRecord?.output ?? toolResultRecord?.error ?? row.content ?? null)
        : null;

      const args = request.includeInputs && rawArgs !== null
        ? this.truncatePayload(rawArgs, outputLimit)
        : null;
      const result = request.includeOutputs && hasResult && rawResult !== null
        ? this.truncatePayload(rawResult, outputLimit)
        : null;
      const rawPayload = request.includeInputs && request.includeOutputs
        ? this.truncatePayload({ call: row.callJson, toolResult: row.toolResult, content: row.content }, outputLimit)
        : null;
      const error = outcome === 'failed' ? this.extractErrorText(toolResultRecord?.error ?? row.content) : null;

      const detail: SessionActionDetailReport = {
        actionId:          request.actionId,
        source:            'chat',
        rowId:             request.parsedActionId.rowId,
        subIndex:          0,
        threadId:          row.threadId,
        canonicalThreadId,
        jobId:             null,
        agentId:           row.agentId,
        provider:          null,
        at:                row.at,
        kind:              'tool_call',
        toolName,
        callId:            row.callId,
        outcome,
        summary:           this.formatToolDetailSummary(toolName, outcome),
        error,
        args,
        result,
        rawPayload,
        outputLimit,
        coverage,
      };

      return this.finalizeDetail(detail, walletMap);
    }

    // Non-tool chat message.
    const roleLabel = row.role?.trim() || 'unknown';
    const result = request.includeOutputs && row.content !== null
      ? this.truncator.truncate(row.content, outputLimit)
      : null;
    const rawPayload = request.includeInputs && request.includeOutputs && row.content !== null
      ? this.truncatePayload({ role: row.role, kind: row.kind, content: row.content }, outputLimit)
      : null;

    const detail: SessionActionDetailReport = {
      actionId:          request.actionId,
      source:            'chat',
      rowId:             request.parsedActionId.rowId,
      subIndex:          0,
      threadId:          row.threadId,
      canonicalThreadId,
      jobId:             null,
      agentId:           row.agentId,
      provider:          null,
      at:                row.at,
      kind:              'message',
      toolName:          null,
      callId:            null,
      outcome:           null,
      summary:           `${ roleLabel } message`,
      error:             null,
      args:              null,
      result,
      rawPayload,
      outputLimit,
      coverage,
    };

    return this.finalizeDetail(detail, walletMap);
  }

  private async inspectJobAction(params: {
    readonly request: TelemetryActionRequest;
    readonly boundary: TelemetryBoundary | null;
    readonly effectiveThrough: string;
    readonly effectiveThroughMs: number;
    readonly walletPattern: string;
    readonly outputLimit: number;
    readonly timeoutMs: number;
    readonly coverage: TelemetryCoverage;
  }): Promise<TelemetryResult<SessionActionDetailReport>> {
    const { request, boundary, effectiveThrough, effectiveThroughMs, walletPattern, outputLimit, timeoutMs, coverage } = params;
    const { rowId, subIndex, canonicalThreadId } = request.parsedActionId;

    const decoded = this.normalizer.decodeJobSubIndex(subIndex);
    if (!decoded) return this.notFound();
    const rawJobId = this.normalizer.decodeJobRowId(rowId);

    if (boundary && !boundary.resolvedJobIds.includes(rawJobId)) {
      return this.notFound();
    }

    const row = await this.repository.fetchJobTaskByKey(
      rawJobId,
      decoded.taskIndex,
      effectiveThrough,
      walletPattern,
      timeoutMs,
    );
    if (!row) return this.notFound();
    if (boundary && !boundary.resolvedJobIds.includes(row.jobId)) {
      return this.notFound();
    }
    coverage.scannedRows += 1;

    const phaseAtIso = this.resolveJobPhaseTimestamp(row, decoded.phase, effectiveThroughMs, effectiveThrough);
    if (!phaseAtIso) return this.notFound();

    const threadCandidates = [row.threadId, row.parentThreadId, canonicalThreadId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    const walletCheck = await this.verifyThreadWalletStatus(
      threadCandidates,
      [row.jobId],
      effectiveThrough,
      walletPattern,
      timeoutMs,
    );
    if (walletCheck.walletSealed) return this.notFound();

    const rawThreadId = row.threadId ?? row.parentThreadId ?? row.jobId;
    if (
      rawThreadId !== canonicalThreadId
      && !this.matchesCanonicalThread(rawThreadId, canonicalThreadId, boundary, walletCheck.aliases)
    ) {
      return this.notFound();
    }

    const isFrozenScope = boundary?.boundaryKind === 'frozen_scope';
    const finishedMs = row.finishedAtMs ?? (row.finishedAt ? Date.parse(row.finishedAt) : Number.NaN);
    const finishedAfterOrMissing = !Number.isFinite(finishedMs)
      || (Number.isFinite(effectiveThroughMs) && finishedMs > effectiveThroughMs)
      || (row.finishedAt !== null && !this.isTimestampWithinCutoff(row.finishedAt, effectiveThroughMs, effectiveThrough));
    const suppressMutableFields = isFrozenScope && finishedAfterOrMissing;
    const frozenTreeNode = isFrozenScope && boundary
      ? boundary.treeNodes.find(node => node.jobId === row.jobId) ?? null
      : null;

    const effectiveTaskStatus = suppressMutableFields
      ? (frozenTreeNode?.status ?? decoded.phase)
      : row.taskStatus;
    const effectiveJobStatus = suppressMutableFields
      ? (frozenTreeNode?.status ?? decoded.phase)
      : row.jobStatus;
    const effectiveCompletionStatus = suppressMutableFields ? null : row.completionStatus;
    const effectiveSummary = suppressMutableFields ? null : row.summary;
    const effectiveStopReason = suppressMutableFields ? null : (row.stopReason ?? row.jobStopReason);
    const effectiveWaitReason = suppressMutableFields ? null : row.waitReason;
    const effectiveJobError = suppressMutableFields ? null : row.jobError;

    const safeLabel = this.walletGuard.scrubSafeLabel(row.label, null);
    const status = effectiveTaskStatus ?? effectiveJobStatus ?? decoded.phase;
    const isErrorStatus = status === 'error' || status === 'failed' || status === 'lost' || status === 'stopped';
    const error = decoded.phase === 'finished' && isErrorStatus
      ? this.extractErrorText(effectiveJobError ?? effectiveStopReason)
      : null;

    const maskedRow: JobLifecycleTelemetryRow = suppressMutableFields
      ? {
          ...row,
          taskStatus:       effectiveTaskStatus,
          jobStatus:        effectiveJobStatus,
          completionStatus: effectiveCompletionStatus,
          summary:          effectiveSummary,
          stopReason:       effectiveStopReason,
          waitReason:       effectiveWaitReason,
          jobError:         effectiveJobError,
          jobStopReason:    null,
        }
      : row;

    const summary = this.formatJobDetailSummary(maskedRow, decoded.phase, decoded.taskIndex, safeLabel);
    const result = request.includeOutputs && effectiveSummary
      ? this.truncator.truncate(effectiveSummary, outputLimit)
      : null;
    const rawPayload = request.includeInputs && request.includeOutputs
      ? this.truncatePayload({
          jobId:            row.jobId,
          taskIndex:        row.taskIndex,
          phase:            decoded.phase,
          taskStatus:       effectiveTaskStatus,
          jobStatus:        effectiveJobStatus,
          completionStatus: effectiveCompletionStatus,
          label:            safeLabel,
          summary:          effectiveSummary,
          stopReason:       effectiveStopReason,
          waitReason:       effectiveWaitReason,
          jobError:         effectiveJobError,
        }, outputLimit)
      : null;

    const detail: SessionActionDetailReport = {
      actionId:          request.actionId,
      source:            'job',
      rowId,
      subIndex,
      threadId:          rawThreadId,
      canonicalThreadId,
      jobId:             row.jobId,
      agentId:           row.agentId,
      provider:          null,
      at:                phaseAtIso,
      kind:              `job_${ decoded.phase }`,
      toolName:          null,
      callId:            null,
      outcome:           null,
      summary,
      error,
      args:              null,
      result,
      rawPayload,
      outputLimit,
      coverage,
    };

    const walletMap = this.buildWalletCallMap(threadCandidates, walletCheck.walletCallIds);
    return this.finalizeDetail(detail, walletMap);
  }

  private finalizeDetail(
    detail: SessionActionDetailReport,
    walletMap: ReadonlyMap<string, ReadonlySet<string>>,
  ): TelemetryResult<SessionActionDetailReport> {
    const safe = this.walletGuard.filterActionDetail(detail, undefined, walletMap);
    if (!safe) return this.notFound();
    this.walletGuard.assertNoWalletLeak(safe, undefined, 'session action detail report');
    return { ok: true, value: safe };
  }

  private async verifyThreadWalletStatus(
    threadIds: readonly string[],
    jobIds: readonly string[],
    throughIso: string,
    walletPattern: string,
    timeoutMs: number,
  ): Promise<ThreadWalletVerification> {
    const cleanThreads = [...new Set(threadIds.filter(id => typeof id === 'string' && id.trim().length > 0))];
    const cleanJobs = [...new Set(jobIds.filter(id => typeof id === 'string' && id.trim().length > 0))];
    const aliases = new Set<string>(cleanThreads);
    const walletCallIds = new Set<string>();

    for (const id of [...cleanThreads, ...cleanJobs]) {
      if (this.walletGuard.touchesWalletText(id)) {
        return { walletSealed: true, walletCallIds, aliases };
      }
    }

    const ctx = await this.repository.fetchThreadWalletContext(
      cleanThreads,
      cleanJobs,
      throughIso,
      walletPattern,
      timeoutMs,
    );

    for (const alias of ctx.aliases) {
      aliases.add(alias);
    }
    for (const callId of ctx.walletCallIds) {
      walletCallIds.add(callId);
    }
    if (ctx.walletOriginDetected) {
      return { walletSealed: true, walletCallIds, aliases };
    }

    return { walletSealed: false, walletCallIds, aliases };
  }

  private isActionInBoundary(
    parsed: TelemetryActionRequest['parsedActionId'],
    boundary: TelemetryBoundary,
  ): boolean {
    if (parsed.source === 'job') {
      const decodedJobId = this.normalizer.decodeJobRowId(parsed.rowId);
      return boundary.resolvedJobIds.includes(decodedJobId);
    }
    if (boundary.resolvedThreadIds.includes(parsed.canonicalThreadId)) return true;
    if (Object.values(boundary.canonicalThreadMap).includes(parsed.canonicalThreadId)) return true;
    return boundary.treeNodes.some(node => node.threadId === parsed.canonicalThreadId);
  }

  private matchesCanonicalThread(
    actualThreadId: string,
    expectedCanonical: string,
    boundary: TelemetryBoundary | null,
    aliases: ReadonlySet<string>,
  ): boolean {
    if (boundary?.boundaryKind === 'frozen_scope') {
      if (actualThreadId === expectedCanonical) {
        return boundary.resolvedThreadIds.includes(actualThreadId)
          || Object.prototype.hasOwnProperty.call(boundary.canonicalThreadMap, actualThreadId)
          || Object.values(boundary.canonicalThreadMap).includes(actualThreadId);
      }
      return boundary.canonicalThreadMap[actualThreadId] === expectedCanonical;
    }
    if (actualThreadId === expectedCanonical) return true;
    if (boundary && boundary.canonicalThreadMap[actualThreadId] === expectedCanonical) return true;
    if (aliases.has(actualThreadId) && aliases.has(expectedCanonical)) return true;
    return false;
  }

  private resolveJobPhaseTimestamp(
    row: JobLifecycleTelemetryRow,
    phase: JobLifecyclePhase,
    throughMs: number,
    throughIso: string,
  ): string | null {
    switch (phase) {
    case 'created':
      return this.boundedIso(row.createdAt, throughMs, throughIso);
    case 'started':
      return this.boundedMsToIso(row.startedAtMs, throughMs);
    case 'finished':
      return this.boundedMsToIso(row.finishedAtMs, throughMs) ?? this.boundedIso(row.finishedAt, throughMs, throughIso);
    case 'returned':
      return this.boundedMsToIso(row.returnedAtMs, throughMs);
    }
  }

  private extractCodexToolName(item: Record<string, unknown>): string {
    const itemType = typeof item.type === 'string' ? item.type : 'unknown_tool';
    if (itemType === 'mcp_tool_call') {
      const server = typeof item.server === 'string' && item.server.trim().length > 0 ? item.server.trim() : null;
      const tool = typeof item.tool === 'string' && item.tool.trim().length > 0 ? item.tool.trim() : 'mcp_tool_call';
      return server ? `${ server }/${ tool }` : tool;
    }
    if (itemType === 'function_call') {
      return typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : 'function_call';
    }
    return itemType;
  }

  private extractCodexCallId(item: Record<string, unknown>): string | null {
    if (typeof item.id === 'string' && item.id.trim().length > 0) return item.id.trim();
    if (typeof item.call_id === 'string' && item.call_id.trim().length > 0) return item.call_id.trim();
    return null;
  }

  private extractCodexArgs(item: Record<string, unknown>): unknown {
    switch (item.type) {
    case 'command_execution': {
      const obj: Record<string, unknown> = {};
      if (item.command !== undefined) obj.command = item.command;
      if (item.cwd !== undefined) obj.cwd = item.cwd;
      return Object.keys(obj).length > 0 ? obj : null;
    }
    case 'web_search':
      return item.query !== undefined ? { query: item.query } : null;
    case 'file_change':
      return item.changes !== undefined ? { changes: item.changes } : null;
    default:
      return item.arguments ?? item.input ?? null;
    }
  }

  private formatToolDetailSummary(toolName: string, outcome: TelemetryOutcomeState): string {
    const prefix = this.normalizer.isShellTool(toolName) ? 'Shell command' : 'Tool call';
    switch (outcome) {
    case 'worked': return `${ prefix } ${ toolName }: worked`;
    case 'failed': return `${ prefix } ${ toolName }: failed`;
    case 'no_result_recorded': return `${ prefix } ${ toolName }: no result recorded`;
    case 'result_not_stored': return `${ prefix } ${ toolName }: result not stored`;
    }
  }

  private formatGraphDetailSummary(eventType: string, raw: Record<string, unknown>): string {
    const detail = typeof raw.reason === 'string' && raw.reason.trim().length > 0
      ? raw.reason.trim()
      : (typeof raw.status === 'string' && raw.status.trim().length > 0 ? raw.status.trim() : null);
    const safeDetail = this.walletGuard.scrubSafeLabel(detail, null);
    switch (eventType) {
    case 'graph_started': return safeDetail ? `Graph started (${ safeDetail })` : 'Graph started';
    case 'graph_completed': return safeDetail ? `Graph completed (${ safeDetail })` : 'Graph completed';
    case 'graph_aborted': return safeDetail ? `Graph aborted: ${ safeDetail }` : 'Graph aborted';
    default: return eventType;
    }
  }

  private formatJobDetailSummary(
    row: JobLifecycleTelemetryRow,
    phase: JobLifecyclePhase,
    taskIndex: number,
    safeLabel: string | null,
  ): string {
    if (phase === 'created') {
      return safeLabel ? `Job created: ${ safeLabel }` : `Job created (${ row.jobId })`;
    }
    if (phase === 'started') {
      return safeLabel ? `Task started: ${ safeLabel }` : `Task ${ taskIndex } started`;
    }
    if (phase === 'finished') {
      const status = row.taskStatus ?? row.jobStatus ?? 'finished';
      return safeLabel ? `Task ${ status }: ${ safeLabel }` : `Task ${ taskIndex } ${ status }`;
    }
    const status = row.completionStatus ?? row.taskStatus ?? 'returned';
    return safeLabel ? `Task returned (${ status }): ${ safeLabel }` : `Task ${ taskIndex } returned (${ status })`;
  }

  private truncatePayload(value: unknown, outputLimit: number): Utf8TruncationResult {
    const serialized = this.serializePayload(value);
    return this.truncator.truncate(serialized, outputLimit);
  }

  private serializePayload(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
      const json = JSON.stringify(value, null, 2);
      return json !== undefined ? json : String(value);
    } catch {
      return String(value);
    }
  }

  private extractErrorText(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    const raw = typeof value === 'string' ? value : this.serializePayload(value);
    const singleLine = raw.replace(/\s+/g, ' ').trim();
    if (singleLine.length === 0) return null;
    if (this.walletGuard.touchesWalletText(singleLine)) return null;
    if (singleLine.length <= SessionActionDetailService.MAX_ERROR_CHARS) return singleLine;
    return `${ singleLine.slice(0, SessionActionDetailService.MAX_ERROR_CHARS - 3) }...`;
  }

  private buildWalletCallMap(
    threadIds: readonly string[],
    walletCallIds: ReadonlySet<string>,
  ): Map<string, ReadonlySet<string>> {
    const map = new Map<string, ReadonlySet<string>>();
    if (walletCallIds.size === 0) return map;
    for (const id of threadIds) {
      if (id) map.set(id, walletCallIds);
    }
    return map;
  }

  private isWalletCall(
    callId: string | null,
    threadId: string,
    canonicalThreadId: string,
    walletMap: ReadonlyMap<string, ReadonlySet<string>>,
  ): boolean {
    if (!callId) return false;
    return this.walletGuard.isWalletCallId(callId, walletMap.get(threadId))
      || this.walletGuard.isWalletCallId(callId, walletMap.get(canonicalThreadId));
  }

  private initCoverage(boundary: TelemetryBoundary | null): TelemetryCoverage {
    if (boundary) {
      return {
        complete:        boundary.coverage.complete,
        truncated:       boundary.coverage.truncated,
        capsHit:         [...boundary.coverage.capsHit],
        scannedRows:     boundary.coverage.scannedRows,
        threadCount:     boundary.coverage.threadCount,
        threadCap:       boundary.coverage.threadCap,
        depthCap:        boundary.coverage.depthCap,
        rowCap:          boundary.coverage.rowCap,
        timedOutSources: [...boundary.coverage.timedOutSources],
        fallbackThreads: [...boundary.coverage.fallbackThreads],
        notes:           [...boundary.coverage.notes],
      };
    }
    return {
      complete:        true,
      truncated:       false,
      capsHit:         [],
      scannedRows:     0,
      threadCount:     1,
      threadCap:       1,
      depthCap:        0,
      rowCap:          2,
      timedOutSources: [],
      fallbackThreads: [],
      notes:           [],
    };
  }

  private recordTimeout(coverage: TelemetryCoverage, sourceName: string): void {
    coverage.complete = false;
    if (!coverage.timedOutSources.includes(sourceName)) {
      coverage.timedOutSources.push(sourceName);
      coverage.notes.push(`Query timed out while reading ${ sourceName }; paired result unavailable.`);
    }
  }

  private isTimestampWithinCutoff(iso: string | null, throughMs: number, throughIso?: string): boolean {
    if (!iso) return true;
    if (throughIso) {
      const candidateMicros = this.parseIsoEpochMicros(iso);
      const throughMicros = this.parseIsoEpochMicros(throughIso);
      if (candidateMicros !== null && throughMicros !== null) {
        return candidateMicros <= throughMicros;
      }
    }
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return false;
    if (Number.isFinite(throughMs) && ms > throughMs) return false;
    return true;
  }

  private boundedIso(iso: string | null, throughMs: number, throughIso?: string): string | null {
    if (!iso) return null;
    if (!this.isTimestampWithinCutoff(iso, throughMs, throughIso)) return null;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return new Date(ms).toISOString();
  }

  private parseBigInt(raw: string | null | undefined): bigint | null {
    if (typeof raw !== 'string' || !SessionActionDetailService.DIGITS_RE.test(raw)) return null;
    return BigInt(raw);
  }

  private parseIsoEpochMicros(raw: string): bigint | null {
    const match = SessionActionDetailService.ISO_8601_UTC_OR_OFFSET_RE.exec(raw.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const rawFrac = match[7] ?? '';
    const tz = match[8];

    let offsetMs = 0;
    if (tz !== 'Z') {
      const sign = tz[0] === '+' ? 1 : -1;
      const tzHour = Number(tz.slice(1, 3));
      const tzMinute = Number(tz.slice(4, 6));
      offsetMs = sign * ((tzHour * 60) + tzMinute) * 60_000;
    }
    const utcWholeSecondMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs;
    if (!Number.isFinite(utcWholeSecondMs)) return null;
    const micros = Number(rawFrac.slice(0, 6).padEnd(6, '0'));
    if (!Number.isFinite(micros)) return null;
    return (BigInt(utcWholeSecondMs) * BigInt(1000)) + BigInt(micros);
  }

  private boundedMsToIso(ms: number | null, throughMs: number): string | null {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
    if (Number.isFinite(throughMs) && ms > throughMs) return null;
    return new Date(Math.floor(ms)).toISOString();
  }

  private cleanToolName(name: string | null): string {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    return trimmed.length > 0 ? trimmed : 'unknown_tool';
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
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

  private notFound(): TelemetryResult<never> {
    return { ok: false, error: SessionActionDetailService.NOT_FOUND_ERROR };
  }
}
