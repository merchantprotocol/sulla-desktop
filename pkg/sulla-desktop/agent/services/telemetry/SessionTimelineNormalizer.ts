// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  ChatTelemetryRow,
  CliToolTelemetryRow,
  JobLifecycleTelemetryRow,
  TranscriptTelemetryRow,
} from '../../database/models/SessionTelemetryRepository';
import { ToolCallOutcomeClassifier } from '../ToolCallOutcomeClassifier';
import { TelemetryCursorCodec } from './TelemetryCursorCodec';
import {
  SHELL_TOOL_NAMES,
  type SessionTimelineEntry,
  type TelemetryBoundary,
  type TelemetryOutcomeState,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';
import { Utf8ByteTruncator } from './Utf8ByteTruncator';

/** Ordered lifecycle phases encoded in `job` actionId `subIndex = taskIndex * 4 + phaseIndex`. */
export const JOB_LIFECYCLE_PHASES = Object.freeze([
  'created',
  'started',
  'finished',
  'returned',
] as const);

export type JobLifecyclePhase = (typeof JOB_LIFECYCLE_PHASES)[number];

export interface SessionTimelineNormalizeInput {
  readonly boundary: TelemetryBoundary;
  readonly transcriptRows: readonly TranscriptTelemetryRow[];
  readonly cliRows: readonly CliToolTelemetryRow[];
  readonly chatRows: readonly ChatTelemetryRow[];
  readonly jobRows: readonly JobLifecycleTelemetryRow[];
  readonly walletCallIdsByThread: ReadonlyMap<string, ReadonlySet<string>>;
  readonly knownTranscriptMessageThreads?: ReadonlySet<string>;
  readonly includeInputs: boolean;
  readonly includeOutputs: boolean;
  readonly previewByteBudget: number;
}

export interface SessionTimelineNormalizedData {
  readonly entries: readonly SessionTimelineEntry[];
  readonly fallbackThreads: readonly string[];
  readonly observedStartAt: string | null;
  readonly observedEndAt: string | null;
}

interface TranscriptToolFingerprint {
  readonly callId: string | null;
  readonly toolNameLower: string;
  readonly eventAtMs: number;
}

/**
 * Normalizes, deduplicates, pairs, classifies, and chronologically sorts
 * raw telemetry rows from `agent_transcript_messages` (`tool_call`, `cli_event`,
 * `graph_*`, `message`), `conversation_messages` (chat tool & message rows),
 * and `agent_jobs`/`agent_job_tasks` into deterministic `SessionTimelineEntry`
 * records strictly bounded by `boundary.through` (and `throughTranscriptId`).
 */
export class SessionTimelineNormalizer {
  static readonly CHAT_TWIN_WINDOW_MS = 120_000;
  private static readonly SHELL_TOOL_SET: ReadonlySet<string> = new Set<string>(SHELL_TOOL_NAMES);
  private static readonly DIGITS_RE = /^\d+$/;
  private static readonly UNSAFE_ID_RE = /[:\s\u0000-\u001f\u007f]/;
  private static readonly ISO_8601_UTC_OR_OFFSET_RE =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
  private static readonly MAX_ERROR_CHARS = 240;

  constructor(
    private readonly outcomeClassifier: ToolCallOutcomeClassifier = new ToolCallOutcomeClassifier(),
    private readonly cursorCodec: TelemetryCursorCodec = new TelemetryCursorCodec(),
    private readonly truncator: Utf8ByteTruncator = new Utf8ByteTruncator(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
  ) {}

  /** True when `toolName` represents a shell execution tool across any provider (incl. Antigravity `run_command`). */
  isShellTool(toolName: string | null | undefined): boolean {
    if (!toolName) return false;
    const lowered = toolName.trim().toLowerCase();
    if (SessionTimelineNormalizer.SHELL_TOOL_SET.has(lowered)) return true;
    const slashIdx = lowered.lastIndexOf('/');
    if (slashIdx >= 0 && SessionTimelineNormalizer.SHELL_TOOL_SET.has(lowered.slice(slashIdx + 1))) {
      return true;
    }
    const mcpIdx = lowered.lastIndexOf('__');
    if (mcpIdx >= 0 && SessionTimelineNormalizer.SHELL_TOOL_SET.has(lowered.slice(mcpIdx + 2))) {
      return true;
    }
    return false;
  }

  /** Encodes `(taskIndex, phase)` into a non-negative `subIndex` for `job` action IDs. */
  encodeJobSubIndex(taskIndex: number, phase: JobLifecyclePhase): number {
    const phaseIndex = JOB_LIFECYCLE_PHASES.indexOf(phase);
    const safeTask = Math.max(0, Math.floor(taskIndex));
    return (safeTask * JOB_LIFECYCLE_PHASES.length) + Math.max(0, phaseIndex);
  }

  /** Decodes a `job` actionId `subIndex` back into `{ taskIndex, phase }`. */
  decodeJobSubIndex(subIndex: number): { readonly taskIndex: number; readonly phase: JobLifecyclePhase } | null {
    if (!Number.isSafeInteger(subIndex) || subIndex < 0) return null;
    const stride = JOB_LIFECYCLE_PHASES.length;
    const phase = JOB_LIFECYCLE_PHASES[subIndex % stride];
    if (!phase) return null;
    return {
      taskIndex: Math.floor(subIndex / stride),
      phase,
    };
  }

  /** Decodes a `job` actionId `rowId` back to its raw `job_id`. */
  decodeJobRowId(rowId: string): string {
    if (rowId.startsWith('b64_')) {
      try {
        return Buffer.from(rowId.slice(4), 'base64url').toString('utf8');
      } catch {
        return rowId;
      }
    }
    return rowId;
  }

  /**
   * Produces a wallet-filtered, deduplicated, paired, chronologically ordered
   * set of `SessionTimelineEntry` records strictly at or before `boundary.through`.
   */
  normalize(input: SessionTimelineNormalizeInput): SessionTimelineNormalizedData {
    const { boundary } = input;
    const throughMs = Date.parse(boundary.through);
    const throughMicros = this.parseIsoEpochMicros(boundary.through);
    const maxTranscriptId = this.parseBigInt(boundary.throughTranscriptId);
    const maxChatSeq = this.parseBigInt(boundary.throughChatSeq);
    const frozenJobIdSet = boundary.boundaryKind === 'frozen_scope'
      ? new Set<string>(boundary.resolvedJobIds)
      : null;
    const walletByCanonical = this.buildCanonicalWalletMap(boundary, input.walletCallIdsByThread);
    const treeNodeByThread = new Map(boundary.treeNodes.map(node => [node.threadId, node]));

    const entries: SessionTimelineEntry[] = [];
    const canonicalToolCallIdsByThread = new Map<string, string[]>();
    const transcriptToolFingerprints = new Map<string, TranscriptToolFingerprint[]>();
    const threadsWithAnyTranscript = new Set<string>();
    const threadsWithTranscriptMessages = new Set<string>();
    if (input.knownTranscriptMessageThreads) {
      for (const threadId of input.knownTranscriptMessageThreads) {
        const canonical = this.canonicalize(boundary, threadId);
        threadsWithTranscriptMessages.add(canonical);
        threadsWithAnyTranscript.add(canonical);
      }
    }

    // 1. Normalize non-cli transcript rows (`tool_call`, `graph_*`, `message`).
    for (const row of input.transcriptRows) {
      const eventAtMs = this.parseBoundedTimestamp(row.at, throughMs, throughMicros);
      if (eventAtMs === null) continue;
      if (maxTranscriptId !== null && this.parseBigInt(row.rowId) !== null && BigInt(row.rowId) > maxTranscriptId) {
        continue;
      }

      const canonicalThreadId = this.canonicalize(boundary, row.threadId);
      const treeNode = treeNodeByThread.get(canonicalThreadId);
      threadsWithAnyTranscript.add(canonicalThreadId);

      if (row.eventType === 'tool_call') {
        if (this.isWalletCall(row.callId, row.threadId, canonicalThreadId, walletByCanonical)) continue;
        const toolName = this.cleanToolName(row.toolName);
        const outcome = this.classifyToolCallRow(row);
        const errorText = outcome === 'failed' ? this.cleanError(row.errorText) : null;
        const argsPreview = input.includeInputs ? this.truncatePreview(row.argsPreview, input.previewByteBudget) : null;
        const resultPreview = input.includeOutputs && row.hasResult
          ? this.truncatePreview(row.resultPreview, input.previewByteBudget)
          : null;
        const cursor = this.cursorCodec.buildTranscriptCursor(eventAtMs, row.rowId, canonicalThreadId, 0);
        const actionId = this.cursorCodec.encodeActionId({
          source:            'transcript',
          rowId:             row.rowId,
          subIndex:          0,
          canonicalThreadId,
        });

        this.recordCanonicalToolCallId(canonicalToolCallIdsByThread, canonicalThreadId, row.callId);
        this.recordTranscriptFingerprint(transcriptToolFingerprints, canonicalThreadId, row.callId, toolName, eventAtMs);

        entries.push({
          actionId,
          at:                new Date(eventAtMs).toISOString(),
          eventAtMs,
          source:            'transcript',
          sourceRank:        cursor.sourceRank,
          rowId:             row.rowId,
          primarySeq:        cursor.primarySeq,
          tieId:             cursor.tieId,
          subIndex:          cursor.subIndex,
          threadId:          row.threadId,
          canonicalThreadId,
          jobId:             row.jobId ?? treeNode?.jobId ?? null,
          agentId:           row.agentId ?? treeNode?.agentId ?? null,
          kind:              'tool_call',
          toolName,
          callId:            row.callId,
          outcome,
          summary:           this.formatToolSummary(toolName, outcome),
          argsPreview,
          resultPreview,
          durationMs:        row.durationMs,
          error:             errorText,
        });
        continue;
      }

      if (row.eventType === 'message') {
        threadsWithTranscriptMessages.add(canonicalThreadId);
        const cursor = this.cursorCodec.buildTranscriptCursor(eventAtMs, row.rowId, canonicalThreadId, 0);
        const actionId = this.cursorCodec.encodeActionId({
          source:            'transcript',
          rowId:             row.rowId,
          subIndex:          0,
          canonicalThreadId,
        });
        const roleLabel = row.role?.trim() || 'unknown';
        entries.push({
          actionId,
          at:                new Date(eventAtMs).toISOString(),
          eventAtMs,
          source:            'transcript',
          sourceRank:        cursor.sourceRank,
          rowId:             row.rowId,
          primarySeq:        cursor.primarySeq,
          tieId:             cursor.tieId,
          subIndex:          cursor.subIndex,
          threadId:          row.threadId,
          canonicalThreadId,
          jobId:             row.jobId ?? treeNode?.jobId ?? null,
          agentId:           row.agentId ?? treeNode?.agentId ?? null,
          kind:              'message',
          toolName:          null,
          callId:            null,
          outcome:           null,
          summary:           `${ roleLabel } message`,
          argsPreview:       null,
          resultPreview:     null,
          durationMs:        null,
          error:             null,
        });
        continue;
      }

      if (row.eventType === 'graph_started' || row.eventType === 'graph_completed' || row.eventType === 'graph_aborted') {
        const cursor = this.cursorCodec.buildTranscriptCursor(eventAtMs, row.rowId, canonicalThreadId, 0);
        const actionId = this.cursorCodec.encodeActionId({
          source:            'transcript',
          rowId:             row.rowId,
          subIndex:          0,
          canonicalThreadId,
        });
        const errorText = row.eventType === 'graph_aborted' ? this.cleanError(row.errorText ?? row.statusText) : null;
        entries.push({
          actionId,
          at:                new Date(eventAtMs).toISOString(),
          eventAtMs,
          source:            'transcript',
          sourceRank:        cursor.sourceRank,
          rowId:             row.rowId,
          primarySeq:        cursor.primarySeq,
          tieId:             cursor.tieId,
          subIndex:          cursor.subIndex,
          threadId:          row.threadId,
          canonicalThreadId,
          jobId:             row.jobId ?? treeNode?.jobId ?? null,
          agentId:           row.agentId ?? treeNode?.agentId ?? null,
          kind:              row.eventType,
          toolName:          null,
          callId:            null,
          outcome:           null,
          summary:           this.formatGraphSummary(row.eventType, row.statusText),
          argsPreview:       null,
          resultPreview:     null,
          durationMs:        null,
          error:             errorText,
        });
      }
    }

    // 2. Pair and normalize CLI tool rows (Claude tool_use + tool_result, Codex item.started + item.completed).
    const claudeResultsByKey = new Map<string, { readonly row: CliToolTelemetryRow; readonly eventAtMs: number }>();
    const codexCompletedByKey = new Map<string, { readonly row: CliToolTelemetryRow; readonly eventAtMs: number }>();
    const codexStartedMsByKey = new Map<string, number>();

    for (const row of input.cliRows) {
      const eventAtMs = this.parseBoundedTimestamp(row.at, throughMs, throughMicros);
      if (eventAtMs === null) continue;
      if (maxTranscriptId !== null && this.parseBigInt(row.rowId) !== null && BigInt(row.rowId) > maxTranscriptId) {
        continue;
      }
      const canonicalThreadId = this.canonicalize(boundary, row.threadId);
      if (this.isWalletCall(row.callId, row.threadId, canonicalThreadId, walletByCanonical)) continue;
      threadsWithAnyTranscript.add(canonicalThreadId);

      if (row.shape === 'claude_tool_result' && row.callId) {
        const key = `${ canonicalThreadId }\u0000${ row.callId }`;
        const existing = claudeResultsByKey.get(key);
        if (!existing || (!existing.row.isError && row.isError)) {
          claudeResultsByKey.set(key, { row, eventAtMs });
        }
      } else if (row.shape === 'codex_item' && row.callId) {
        const key = `${ canonicalThreadId }\u0000${ row.callId }`;
        if (row.cliPhase === 'item.completed') {
          codexCompletedByKey.set(key, { row, eventAtMs });
        } else if (row.cliPhase === 'item.started') {
          const prev = codexStartedMsByKey.get(key);
          if (prev === undefined || eventAtMs < prev) {
            codexStartedMsByKey.set(key, eventAtMs);
          }
        }
      }
    }

    const seenCliCalls = new Set<string>();
    for (const row of input.cliRows) {
      if (row.shape === 'claude_tool_result') continue;
      const eventAtMs = this.parseBoundedTimestamp(row.at, throughMs, throughMicros);
      if (eventAtMs === null) continue;
      if (maxTranscriptId !== null && this.parseBigInt(row.rowId) !== null && BigInt(row.rowId) > maxTranscriptId) {
        continue;
      }

      const canonicalThreadId = this.canonicalize(boundary, row.threadId);
      if (this.isWalletCall(row.callId, row.threadId, canonicalThreadId, walletByCanonical)) continue;

      // Drop CLI fallback rows already represented by a canonical `tool_call` row.
      if (row.callId && this.hasCanonicalToolCall(canonicalToolCallIdsByThread, canonicalThreadId, row.callId)) {
        continue;
      }

      // Drop Codex `item.started` when its paired `item.completed` exists at or before `through`.
      if (row.shape === 'codex_item' && row.cliPhase === 'item.started' && row.callId) {
        const key = `${ canonicalThreadId }\u0000${ row.callId }`;
        if (codexCompletedByKey.has(key)) continue;
      }

      if (row.callId) {
        const dedupeKey = `${ row.shape }\u0000${ canonicalThreadId }\u0000${ row.callId }`;
        if (seenCliCalls.has(dedupeKey)) continue;
        seenCliCalls.add(dedupeKey);
      }

      const treeNode = treeNodeByThread.get(canonicalThreadId);
      const toolName = this.cleanToolName(row.toolName);
      let outcome: TelemetryOutcomeState;
      let resultPreview: string | null = null;
      let durationMs: number | null = null;
      let errorText: string | null = null;

      if (row.shape === 'claude_tool_use') {
        const paired = row.callId ? claudeResultsByKey.get(`${ canonicalThreadId }\u0000${ row.callId }`) : undefined;
        if (paired) {
          outcome = paired.row.isError ? 'failed' : 'worked';
          resultPreview = input.includeOutputs
            ? this.truncatePreview(paired.row.resultPreview, input.previewByteBudget)
            : null;
          if (paired.eventAtMs >= eventAtMs) {
            durationMs = paired.eventAtMs - eventAtMs;
          }
          if (paired.row.isError) {
            errorText = this.cleanError(paired.row.errorText ?? paired.row.resultPreview);
          }
        } else {
          outcome = 'no_result_recorded';
        }
      } else {
        // Codex item (`item.completed` or unpaired `item.started`).
        const isFailed = this.outcomeClassifier.isFailed(row.outcome);
        if (row.hasResult) {
          outcome = isFailed ? 'failed' : 'worked';
          resultPreview = input.includeOutputs
            ? this.truncatePreview(row.resultPreview, input.previewByteBudget)
            : null;
          if (row.callId) {
            const startedMs = codexStartedMsByKey.get(`${ canonicalThreadId }\u0000${ row.callId }`);
            if (startedMs !== undefined && eventAtMs >= startedMs) {
              durationMs = eventAtMs - startedMs;
            }
          }
          if (isFailed) {
            errorText = this.cleanError(row.errorText ?? row.resultPreview);
          }
        } else {
          outcome = isFailed ? 'failed' : 'no_result_recorded';
          if (isFailed) {
            errorText = this.cleanError(row.errorText);
          }
        }
      }

      const argsPreview = input.includeInputs ? this.truncatePreview(row.argsPreview, input.previewByteBudget) : null;
      const subIndex = Math.max(0, Math.floor(row.subIndex));
      const cursor = this.cursorCodec.buildTranscriptCursor(eventAtMs, row.rowId, canonicalThreadId, subIndex);
      const actionId = this.cursorCodec.encodeActionId({
        source:            'transcript',
        rowId:             row.rowId,
        subIndex,
        canonicalThreadId,
      });

      this.recordTranscriptFingerprint(transcriptToolFingerprints, canonicalThreadId, row.callId, toolName, eventAtMs);

      entries.push({
        actionId,
        at:                new Date(eventAtMs).toISOString(),
        eventAtMs,
        source:            'transcript',
        sourceRank:        cursor.sourceRank,
        rowId:             row.rowId,
        primarySeq:        cursor.primarySeq,
        tieId:             cursor.tieId,
        subIndex:          cursor.subIndex,
        threadId:          row.threadId,
        canonicalThreadId,
        jobId:             row.jobId ?? treeNode?.jobId ?? null,
        agentId:           row.agentId ?? treeNode?.agentId ?? null,
        kind:              'tool_call',
        toolName,
        callId:            row.callId,
        outcome,
        summary:           this.formatToolSummary(toolName, outcome),
        argsPreview,
        resultPreview,
        durationMs,
        error:             errorText,
      });
    }

    // 3. Normalize chat rows (`conversation_messages`), deduplicating transcript twins.
    const fallbackThreadSet = new Set<string>();
    for (const row of input.chatRows) {
      const eventAtMs = this.parseBoundedTimestamp(row.at, throughMs, throughMicros);
      if (eventAtMs === null) continue;
      const rowSeq = this.parseBigInt(row.seq);
      if (maxChatSeq !== null && rowSeq !== null && rowSeq > maxChatSeq) {
        continue;
      }

      const canonicalThreadId = this.canonicalize(boundary, row.transcriptThreadId || row.threadId || row.conversationId);
      if (this.isWalletCall(row.callId, row.threadId, canonicalThreadId, walletByCanonical)) continue;
      if (this.isWalletCall(row.callId, row.transcriptThreadId, canonicalThreadId, walletByCanonical)) continue;
      if (this.isWalletCall(row.callId, row.conversationId, canonicalThreadId, walletByCanonical)) continue;

      const treeNode = treeNodeByThread.get(canonicalThreadId);
      const safeRowId = this.safeChatRowId(row.messageId, row.seq);
      const cursor = this.cursorCodec.buildChatCursor(eventAtMs, row.seq, row.conversationId, row.messageId, 0);
      const actionId = this.cursorCodec.encodeActionId({
        source:            'chat',
        rowId:             safeRowId,
        subIndex:          0,
        canonicalThreadId,
      });

      if (row.toolName !== null) {
        const toolName = this.cleanToolName(row.toolName);
        if (this.hasTranscriptTwin(transcriptToolFingerprints, canonicalThreadId, row.callId, toolName, eventAtMs)) {
          continue;
        }
        if (!threadsWithAnyTranscript.has(canonicalThreadId)) {
          fallbackThreadSet.add(canonicalThreadId);
        }

        const outcome = this.classifyChatToolRow(row);
        const argsPreview = input.includeInputs ? this.truncatePreview(row.argsPreview, input.previewByteBudget) : null;
        const resultPreview = input.includeOutputs && row.hasResult
          ? this.truncatePreview(row.resultPreview, input.previewByteBudget)
          : null;
        const errorText = outcome === 'failed' ? this.cleanError(row.errorText) : null;

        entries.push({
          actionId,
          at:                new Date(eventAtMs).toISOString(),
          eventAtMs,
          source:            'chat',
          sourceRank:        cursor.sourceRank,
          rowId:             safeRowId,
          primarySeq:        cursor.primarySeq,
          tieId:             cursor.tieId,
          subIndex:          cursor.subIndex,
          threadId:          row.threadId,
          canonicalThreadId,
          jobId:             treeNode?.jobId ?? null,
          agentId:           row.agentId ?? treeNode?.agentId ?? null,
          kind:              'tool_call',
          toolName,
          callId:            row.callId,
          outcome,
          summary:           this.formatToolSummary(toolName, outcome),
          argsPreview,
          resultPreview,
          durationMs:        null,
          error:             errorText,
        });
      } else {
        // Avoid duplicating messages when the canonical thread already has transcript messages.
        if (threadsWithTranscriptMessages.has(canonicalThreadId)) continue;
        if (!threadsWithAnyTranscript.has(canonicalThreadId)) {
          fallbackThreadSet.add(canonicalThreadId);
        }
        const roleLabel = row.role?.trim() || 'unknown';
        entries.push({
          actionId,
          at:                new Date(eventAtMs).toISOString(),
          eventAtMs,
          source:            'chat',
          sourceRank:        cursor.sourceRank,
          rowId:             safeRowId,
          primarySeq:        cursor.primarySeq,
          tieId:             cursor.tieId,
          subIndex:          cursor.subIndex,
          threadId:          row.threadId,
          canonicalThreadId,
          jobId:             treeNode?.jobId ?? null,
          agentId:           row.agentId ?? treeNode?.agentId ?? null,
          kind:              'message',
          toolName:          null,
          callId:            null,
          outcome:           null,
          summary:           `${ roleLabel } message`,
          argsPreview:       null,
          resultPreview:     null,
          durationMs:        null,
          error:             null,
        });
      }
    }

    // 4. Normalize `job_lifecycle` events (`created`, `started`, `finished`, `returned`), strictly `<= through`.
    const createdEmittedJobs = new Set<string>();
    for (const row of input.jobRows) {
      if (frozenJobIdSet && !frozenJobIdSet.has(row.jobId)) continue;
      const taskIndex = Math.max(0, row.taskIndex ?? 0);
      const rawThreadId = row.threadId ?? row.parentThreadId ?? row.jobId;
      const canonicalThreadId = this.canonicalize(boundary, rawThreadId);
      const safeLabel = this.walletGuard.scrubSafeLabel(row.label, null);
      const safeJobRowId = this.safeJobRowId(row.jobId);

      const createdMs = this.parseBoundedTimestamp(row.createdAt, throughMs, throughMicros);
      if (createdMs !== null && !createdEmittedJobs.has(row.jobId)) {
        createdEmittedJobs.add(row.jobId);
        entries.push(this.buildJobEntry({
          jobId:             row.jobId,
          safeJobRowId,
          taskIndex,
          phase:             'created',
          eventAtMs:         createdMs,
          threadId:          rawThreadId,
          canonicalThreadId,
          agentId:           row.agentId,
          summary:           safeLabel ? `Job created: ${ safeLabel }` : `Job created (${ row.jobId })`,
          durationMs:        null,
          error:             null,
        }));
      }

      const startedMs = this.boundedEpochMs(row.startedAtMs, throughMs);
      if (startedMs !== null) {
        entries.push(this.buildJobEntry({
          jobId:             row.jobId,
          safeJobRowId,
          taskIndex,
          phase:             'started',
          eventAtMs:         startedMs,
          threadId:          rawThreadId,
          canonicalThreadId,
          agentId:           row.agentId,
          summary:           safeLabel ? `Task started: ${ safeLabel }` : `Task ${ taskIndex } started`,
          durationMs:        null,
          error:             null,
        }));
      }

      const finishedMs = this.boundedEpochMs(row.finishedAtMs, throughMs)
        ?? this.parseBoundedTimestamp(row.finishedAt, throughMs, throughMicros);
      if (finishedMs !== null) {
        const status = row.taskStatus ?? row.jobStatus ?? 'finished';
        const isErrorStatus = status === 'error' || status === 'failed' || status === 'lost' || status === 'stopped';
        const errorText = isErrorStatus
          ? this.cleanError(row.jobError ?? row.stopReason ?? row.jobStopReason)
          : null;
        const durationMs = startedMs !== null && finishedMs >= startedMs ? finishedMs - startedMs : null;
        entries.push(this.buildJobEntry({
          jobId:             row.jobId,
          safeJobRowId,
          taskIndex,
          phase:             'finished',
          eventAtMs:         finishedMs,
          threadId:          rawThreadId,
          canonicalThreadId,
          agentId:           row.agentId,
          summary:           safeLabel ? `Task ${ status }: ${ safeLabel }` : `Task ${ taskIndex } ${ status }`,
          durationMs,
          error:             errorText,
        }));
      }

      const returnedMs = this.boundedEpochMs(row.returnedAtMs, throughMs);
      if (returnedMs !== null && returnedMs !== finishedMs) {
        const status = row.completionStatus ?? row.taskStatus ?? 'returned';
        entries.push(this.buildJobEntry({
          jobId:             row.jobId,
          safeJobRowId,
          taskIndex,
          phase:             'returned',
          eventAtMs:         returnedMs,
          threadId:          rawThreadId,
          canonicalThreadId,
          agentId:           row.agentId,
          summary:           safeLabel ? `Task returned (${ status }): ${ safeLabel }` : `Task ${ taskIndex } returned (${ status })`,
          durationMs:        startedMs !== null && returnedMs >= startedMs ? returnedMs - startedMs : null,
          error:             null,
        }));
      }
    }

    // 5. Node-side defense-in-depth wallet filtering, chronological sort, and key deduplication.
    const safeEntries = this.walletGuard.filterTimelineEntries(entries, undefined, walletByCanonical);
    safeEntries.sort((a, b) => this.cursorCodec.compareCursorKeys(a, b));

    const deduped: SessionTimelineEntry[] = [];
    for (const entry of safeEntries) {
      const prev = deduped[deduped.length - 1];
      if (prev && this.cursorCodec.compareCursorKeys(prev, entry) === 0) {
        continue;
      }
      deduped.push(entry);
    }

    let minMs: number | null = null;
    let maxMs: number | null = null;
    for (const entry of deduped) {
      if (minMs === null || entry.eventAtMs < minMs) minMs = entry.eventAtMs;
      if (maxMs === null || entry.eventAtMs > maxMs) maxMs = entry.eventAtMs;
    }

    return {
      entries:         deduped,
      fallbackThreads: [...fallbackThreadSet].sort(),
      observedStartAt: minMs !== null ? new Date(minMs).toISOString() : null,
      observedEndAt:   maxMs !== null ? new Date(maxMs).toISOString() : null,
    };
  }

  private buildJobEntry(params: {
    readonly jobId: string;
    readonly safeJobRowId: string;
    readonly taskIndex: number;
    readonly phase: JobLifecyclePhase;
    readonly eventAtMs: number;
    readonly threadId: string;
    readonly canonicalThreadId: string;
    readonly agentId: string | null;
    readonly summary: string;
    readonly durationMs: number | null;
    readonly error: string | null;
  }): SessionTimelineEntry {
    const cursor = this.cursorCodec.buildJobLifecycleCursor(
      params.eventAtMs,
      params.jobId,
      params.taskIndex,
      params.phase,
      0,
    );
    const actionSubIndex = this.encodeJobSubIndex(params.taskIndex, params.phase);
    const actionId = this.cursorCodec.encodeActionId({
      source:            'job',
      rowId:             params.safeJobRowId,
      subIndex:          actionSubIndex,
      canonicalThreadId: params.canonicalThreadId,
    });

    return {
      actionId,
      at:                new Date(params.eventAtMs).toISOString(),
      eventAtMs:         params.eventAtMs,
      source:            'job_lifecycle',
      sourceRank:        cursor.sourceRank,
      rowId:             params.safeJobRowId,
      primarySeq:        cursor.primarySeq,
      tieId:             cursor.tieId,
      subIndex:          cursor.subIndex,
      threadId:          params.threadId,
      canonicalThreadId: params.canonicalThreadId,
      jobId:             params.jobId,
      agentId:           params.agentId,
      kind:              `job_${ params.phase }`,
      toolName:          null,
      callId:            null,
      outcome:           null,
      summary:           params.summary,
      argsPreview:       null,
      resultPreview:     null,
      durationMs:        params.durationMs,
      error:             params.error,
    };
  }

  private classifyToolCallRow(row: TranscriptTelemetryRow): TelemetryOutcomeState {
    if (row.storage?.truncated === true && !row.hasResult) return 'result_not_stored';
    if (row.hasResult && this.outcomeClassifier.isFailed(row.outcome)) return 'failed';
    if (row.hasResult) return 'worked';
    return 'no_result_recorded';
  }

  private classifyChatToolRow(row: ChatTelemetryRow): TelemetryOutcomeState {
    if (this.outcomeClassifier.isFailed(row.outcome)) return 'failed';
    if (row.hasResult) return 'worked';
    return 'no_result_recorded';
  }

  private buildCanonicalWalletMap(
    boundary: TelemetryBoundary,
    rawMap: ReadonlyMap<string, ReadonlySet<string>>,
  ): Map<string, Set<string>> {
    const merged = new Map<string, Set<string>>();
    const addAll = (key: string, ids: ReadonlySet<string>): void => {
      const target = merged.get(key) ?? new Set<string>();
      for (const id of ids) target.add(id);
      merged.set(key, target);
    };

    for (const [threadId, ids] of rawMap.entries()) {
      addAll(threadId, ids);
      const canonical = this.canonicalize(boundary, threadId);
      if (canonical !== threadId) {
        addAll(canonical, ids);
      }
    }
    return merged;
  }

  private isWalletCall(
    callId: string | null,
    rawThreadId: string,
    canonicalThreadId: string,
    walletMap: ReadonlyMap<string, ReadonlySet<string>>,
  ): boolean {
    if (!callId) return false;
    return this.walletGuard.isWalletCallId(callId, walletMap.get(rawThreadId))
      || this.walletGuard.isWalletCallId(callId, walletMap.get(canonicalThreadId));
  }

  private recordCanonicalToolCallId(map: Map<string, string[]>, canonicalThreadId: string, callId: string | null): void {
    if (!callId) return;
    const list = map.get(canonicalThreadId) ?? [];
    list.push(callId);
    map.set(canonicalThreadId, list);
  }

  private hasCanonicalToolCall(
    map: ReadonlyMap<string, readonly string[]>,
    canonicalThreadId: string,
    callId: string,
  ): boolean {
    const recorded = map.get(canonicalThreadId);
    if (!recorded || recorded.length === 0) return false;
    const suffix = `-${ this.scopedSuffix(callId) }`;
    return recorded.some(
      id => id === callId || id.endsWith(suffix) || callId.endsWith(`-${ this.scopedSuffix(id) }`),
    );
  }

  private recordTranscriptFingerprint(
    map: Map<string, TranscriptToolFingerprint[]>,
    canonicalThreadId: string,
    callId: string | null,
    toolName: string,
    eventAtMs: number,
  ): void {
    const list = map.get(canonicalThreadId) ?? [];
    list.push({
      callId,
      toolNameLower: toolName.toLowerCase(),
      eventAtMs,
    });
    map.set(canonicalThreadId, list);
  }

  private hasTranscriptTwin(
    map: ReadonlyMap<string, readonly TranscriptToolFingerprint[]>,
    canonicalThreadId: string,
    chatCallId: string | null,
    toolName: string,
    eventAtMs: number,
  ): boolean {
    const recorded = map.get(canonicalThreadId);
    if (!recorded || recorded.length === 0) return false;

    const normalizedId = chatCallId ? chatCallId.replace(/^tool_/, '') : '';
    if (normalizedId.length > 0) {
      const suffix = `-${ this.scopedSuffix(normalizedId) }`;
      return recorded.some(
        fp => fp.callId !== null && (
          fp.callId === normalizedId
          || fp.callId.endsWith(suffix)
          || normalizedId.endsWith(`-${ this.scopedSuffix(fp.callId) }`)
        ),
      );
    }

    const loweredTool = toolName.toLowerCase();
    return recorded.some(
      fp => fp.toolNameLower === loweredTool
        && Math.abs(fp.eventAtMs - eventAtMs) <= SessionTimelineNormalizer.CHAT_TWIN_WINDOW_MS,
    );
  }

  private canonicalize(boundary: TelemetryBoundary, threadId: string): string {
    return boundary.canonicalThreadMap[threadId] ?? threadId;
  }

  private formatToolSummary(toolName: string, outcome: TelemetryOutcomeState): string {
    const prefix = this.isShellTool(toolName) ? 'Shell command' : 'Tool call';
    switch (outcome) {
    case 'worked': return `${ prefix } ${ toolName }: worked`;
    case 'failed': return `${ prefix } ${ toolName }: failed`;
    case 'no_result_recorded': return `${ prefix } ${ toolName }: no result recorded`;
    case 'result_not_stored': return `${ prefix } ${ toolName }: result not stored`;
    }
  }

  private formatGraphSummary(eventType: string, statusText: string | null): string {
    const cleanStatus = this.walletGuard.scrubSafeLabel(statusText, null);
    switch (eventType) {
    case 'graph_started': return cleanStatus ? `Graph started (${ cleanStatus })` : 'Graph started';
    case 'graph_completed': return cleanStatus ? `Graph completed (${ cleanStatus })` : 'Graph completed';
    case 'graph_aborted': return cleanStatus ? `Graph aborted: ${ cleanStatus }` : 'Graph aborted';
    default: return eventType;
    }
  }

  private truncatePreview(value: string | null | undefined, maxBytes: number): string | null {
    if (typeof value !== 'string' || value.length === 0) return null;
    if (this.walletGuard.touchesWalletText(value)) return null;
    return this.truncator.truncate(value, maxBytes).text;
  }

  private cleanError(value: string | null | undefined): string | null {
    if (typeof value !== 'string') return null;
    const singleLine = value.replace(/\s+/g, ' ').trim();
    if (singleLine.length === 0) return null;
    if (this.walletGuard.touchesWalletText(singleLine)) return null;
    if (singleLine.length <= SessionTimelineNormalizer.MAX_ERROR_CHARS) return singleLine;
    return `${ singleLine.slice(0, SessionTimelineNormalizer.MAX_ERROR_CHARS - 3) }...`;
  }

  private cleanToolName(toolName: string | null | undefined): string {
    const trimmed = typeof toolName === 'string' ? toolName.trim() : '';
    return trimmed.length > 0 ? trimmed : 'unknown_tool';
  }

  private safeChatRowId(messageId: string, seq: string): string {
    if (messageId && !SessionTimelineNormalizer.UNSAFE_ID_RE.test(messageId)) {
      return messageId;
    }
    return `seq_${ seq }`;
  }

  private safeJobRowId(jobId: string): string {
    if (jobId && !SessionTimelineNormalizer.UNSAFE_ID_RE.test(jobId)) {
      return jobId;
    }
    return `b64_${ Buffer.from(jobId, 'utf8').toString('base64url') }`;
  }

  private scopedSuffix(callId: string): string {
    return callId.replace(/[^A-Za-z0-9_.-]/g, '-');
  }

  private parseBoundedTimestamp(
    iso: string | null | undefined,
    throughMs: number,
    throughMicros: bigint | null = null,
  ): number | null {
    if (!iso) return null;
    if (throughMicros !== null) {
      const candidateMicros = this.parseIsoEpochMicros(iso);
      if (candidateMicros !== null && candidateMicros > throughMicros) {
        return null;
      }
    }
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return null;
    if (Number.isFinite(throughMs) && ms > throughMs) return null;
    return ms;
  }

  private parseIsoEpochMicros(raw: string): bigint | null {
    const match = SessionTimelineNormalizer.ISO_8601_UTC_OR_OFFSET_RE.exec(raw.trim());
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

  private boundedEpochMs(ms: number | null | undefined, throughMs: number): number | null {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null;
    if (Number.isFinite(throughMs) && ms > throughMs) return null;
    return Math.floor(ms);
  }

  private parseBigInt(raw: string | null | undefined): bigint | null {
    if (typeof raw !== 'string' || !SessionTimelineNormalizer.DIGITS_RE.test(raw)) return null;
    return BigInt(raw);
  }
}
