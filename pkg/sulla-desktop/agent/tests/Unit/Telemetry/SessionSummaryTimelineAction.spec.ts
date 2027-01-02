// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { PricingCatalog } from '@pkg/agent/app/Services/ProviderUsage/PricingCatalog';
import {
  SessionTelemetryRepository,
  type ChatTelemetryRow,
  type CliToolTelemetryRow,
  type JobLifecycleTelemetryRow,
  type SessionTelemetryDatabase,
  type SingleChatRow,
  type SingleClaudeCompanionResult,
  type SingleTranscriptRow,
  type TelemetryQueryBatchResult,
  type ThreadWalletContextResult,
  type TranscriptTelemetryRow,
} from '@pkg/agent/database/models/SessionTelemetryRepository';
import type {
  ScopeConversationRow,
  ScopeGraphEdgeRow,
  ScopeGraphQueryParams,
  ScopeJobTaskRow,
  ScopeWalletCursorRow,
  TelemetryScopeRepository,
} from '@pkg/agent/database/models/TelemetryScopeRepository';
import { SessionActionDetailService } from '@pkg/agent/services/telemetry/SessionActionDetailService';
import { SessionSummaryService } from '@pkg/agent/services/telemetry/SessionSummaryService';
import {
  SessionTelemetryFacade,
  type FrozenScopeResolver,
} from '@pkg/agent/services/telemetry/SessionTelemetryFacade';
import { SessionTelemetryFormatter } from '@pkg/agent/services/telemetry/SessionTelemetryFormatter';
import { SessionTimelineNormalizer } from '@pkg/agent/services/telemetry/SessionTimelineNormalizer';
import { SessionTimelineService } from '@pkg/agent/services/telemetry/SessionTimelineService';
import { TelemetryCursorCodec } from '@pkg/agent/services/telemetry/TelemetryCursorCodec';
import { TelemetryScopeResolver } from '@pkg/agent/services/telemetry/TelemetryScopeResolver';
import type {
  SessionCostReader,
  SessionCostReport,
  TelemetryBoundary,
  TelemetryResult,
} from '@pkg/agent/services/telemetry/TelemetryTypes';
import { TelemetryWalletGuard } from '@pkg/agent/services/telemetry/TelemetryWalletGuard';
import { RecallConversationsWorker } from '@pkg/agent/tools/meta/recall_conversations';

const THROUGH = '2026-12-16T18:00:00.000Z';

function makeBoundary(overrides: Partial<TelemetryBoundary> = {}): TelemetryBoundary {
  const catalog = new PricingCatalog();
  const through = overrides.through ?? THROUGH;
  return {
    boundaryKind:        'live',
    scopeName:           null,
    seedIds:             ['parent-thread'],
    resolvedThreadIds:   ['parent-thread', 'child-thread'],
    resolvedJobIds:      ['job-1'],
    canonicalThreadMap:  { 'parent-thread': 'parent-thread', 'child-thread': 'child-thread' },
    treeNodes:           [
      {
        threadId: 'parent-thread', jobId: null, parentThreadId: null, parentJobId: null,
        agentId: 'coding-manager', label: 'Epic B', status: 'active',
        createdAt: '2026-12-16T17:00:00.000Z', finishedAt: null, depth: 0,
      },
      {
        threadId: 'child-thread', jobId: 'job-1', parentThreadId: 'parent-thread', parentJobId: null,
        agentId: 'sonnet-worker', label: 'Build summary', status: 'completed',
        createdAt: '2026-12-16T17:05:00.000Z', finishedAt: '2026-12-16T17:20:00.000Z', depth: 1,
      },
    ],
    through,
    throughTranscriptId: null,
    pricingContext:      { ...catalog.snapshot(), referenceTime: through },
    outcomeInventory:    null,
    coverage:            {
      complete: true, truncated: false, capsHit: [], scannedRows: 2, threadCount: 2,
      threadCap: 500, depthCap: 8, rowCap: 2_000, timedOutSources: [], fallbackThreads: [], notes: [],
    },
    ...overrides,
  };
}

function fakeTelemetryRepo(overrides: Partial<{
  walletCallIds: Map<string, ReadonlySet<string>>;
  transcriptMessageThreads: ReadonlySet<string>;
  transcriptRows: TranscriptTelemetryRow[];
  cliRows: CliToolTelemetryRow[];
  chatRows: ChatTelemetryRow[];
  jobRows: JobLifecycleTelemetryRow[];
  singleTranscript: Record<string, SingleTranscriptRow>;
  claudeCompanion: Record<string, SingleClaudeCompanionResult>;
  singleChat: Record<string, SingleChatRow>;
  walletContext: ThreadWalletContextResult;
  transcriptBatchResult: TelemetryQueryBatchResult<TranscriptTelemetryRow>;
  transcriptError: Error;
  onNonCliParams: (params: any) => void;
}> = {}): SessionTelemetryRepository {
  return {
    fetchWalletCallIds: async() => ({
      map:      overrides.walletCallIds ?? new Map<string, ReadonlySet<string>>(),
      timedOut: false,
    }),
    fetchThreadsWithTranscriptMessages: async() => ({
      threadIds: overrides.transcriptMessageThreads ?? new Set<string>(),
      timedOut:  false,
    }),
    fetchNonCliTranscriptEvents: async(params: any) => {
      overrides.onNonCliParams?.(params);
      if (overrides.transcriptError) throw overrides.transcriptError;
      if (overrides.transcriptBatchResult) return overrides.transcriptBatchResult;
      const rows = overrides.transcriptRows ?? [];
      return { rows, scannedRows: rows.length, rowCapHit: false, timedOut: false };
    },
    fetchCliToolEvents: async() => {
      const rows = overrides.cliRows ?? [];
      return { rows, scannedRows: rows.length, rowCapHit: false, timedOut: false };
    },
    fetchChatEvents: async() => {
      const rows = overrides.chatRows ?? [];
      return { rows, scannedRows: rows.length, rowCapHit: false, timedOut: false };
    },
    fetchJobLifecycleEvents: async() => {
      const rows = overrides.jobRows ?? [];
      return { rows, scannedRows: rows.length, rowCapHit: false, timedOut: false };
    },
    fetchTranscriptRowById: async(rowId: string) => overrides.singleTranscript?.[rowId] ?? null,
    fetchClaudeCompanionResult: async(_threadId: string, callId: string) => overrides.claudeCompanion?.[callId] ?? null,
    fetchCodexCompanionResult: async() => null,
    fetchChatRowById: async(messageId: string) => overrides.singleChat?.[messageId] ?? null,
    fetchJobTaskByKey: async() => null,
    fetchThreadWalletContext: async() => overrides.walletContext ?? {
      walletOriginDetected: false,
      aliases:              ['parent-thread', 'child-thread'],
      walletCallIds:        [],
    },
  } as unknown as SessionTelemetryRepository;
}

describe('SessionSummaryService (T1, T4, T11)', () => {
  // Story: Agents can inspect a bounded session summary with observed time span, child tree, tool counts by outcome, advisory diagnostics, and rolled-up cost without dumping raw prompts
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T1, T4)
  // Catches: missing tool outcomes, diagnostics masquerading as accepted findings, unpaired crashed calls inferred as worked, or raw prompts leaking into summary
  it('aggregates observed span, tool outcomes, advisory diagnostics, unpaired calls, and cost without raw prompt dumps', async() => {
    const repo = fakeTelemetryRepo({
      transcriptRows: [
        {
          rowId: '1', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
          eventType: 'message', role: 'user', at: '2026-12-16T17:01:00.000Z',
          toolName: null, callId: null, argsPreview: null, hasResult: false, resultPreview: null,
          outcome: null, durationMs: null, storage: null, errorText: null, statusText: null,
        },
        {
          rowId: '2', threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:06:00.000Z',
          toolName: 'exec', callId: 'c1', argsPreview: 'SUPER_SECRET_RAW_PROMPT_BODY', hasResult: true,
          resultPreview: 'RAW_TOOL_DUMP_PAYLOAD', outcome: { exit_code: 1 }, durationMs: 120,
          storage: null, errorText: 'exit code 1', statusText: null,
        },
        {
          rowId: '3', threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:07:00.000Z',
          toolName: 'exec', callId: 'c2', argsPreview: null, hasResult: true,
          resultPreview: null, outcome: { exit_code: 1 }, durationMs: 90,
          storage: null, errorText: 'exit code 1', statusText: null,
        },
        {
          rowId: '4', threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:08:00.000Z',
          toolName: 'exec', callId: 'c3', argsPreview: null, hasResult: true,
          resultPreview: null, outcome: { exit_code: 0 }, durationMs: 80,
          storage: null, errorText: null, statusText: null,
        },
        // T4: unpaired crashed tool call -> must be no_result_recorded, never worked
        {
          rowId: '5', threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:09:00.000Z',
          toolName: 'read_file', callId: 'c4', argsPreview: null, hasResult: false,
          resultPreview: null, outcome: null, durationMs: null,
          storage: null, errorText: null, statusText: null,
        },
        // Result omitted by storage truncation -> result_not_stored
        {
          rowId: '6', threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:10:00.000Z',
          toolName: 'search_web', callId: 'c5', argsPreview: null, hasResult: false,
          resultPreview: null, outcome: null, durationMs: null,
          storage: { truncated: true, original_byte_size: 250_000 }, errorText: null, statusText: null,
        },
      ],
    });

    const fakeCostReport: SessionCostReport = {
      boundaryKind:         'live',
      scopeName:            null,
      through:              THROUGH,
      pricingReferenceTime: THROUGH,
      totalCostUsd:         1.25,
      totalCacheSavingsUsd: 0.1,
      tokens:               { inputTokens: 100_000, outputTokens: 10_000, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 110_000 },
      pricedCalls:          2,
      unpricedCalls:        0,
      contributors:         [],
      byModel:              [],
      byProvider:           [],
      unitEconomics:        null,
      coverage:             makeBoundary().coverage,
    };
    const fakeCostReader: SessionCostReader = { readCost: async() => fakeCostReport };

    const service = new SessionSummaryService(repo, new SessionTimelineNormalizer(), new TelemetryWalletGuard(), fakeCostReader);
    const summary = await service.buildSummary(makeBoundary());

    expect(summary.observedStartAt).toBe('2026-12-16T17:01:00.000Z');
    expect(summary.observedEndAt).toBe('2026-12-16T17:10:00.000Z');
    expect(summary.treeNodes).toHaveLength(2);
    expect(summary.counts).toMatchObject({
      threads:          2,
      jobs:             1,
      toolCalls:        5,
      worked:           1,
      failed:           2,
      noResultRecorded: 1,
      resultNotStored:  1,
      messages:         1,
    });
    expect(summary.topTools[0]).toEqual({
      toolName: 'exec', totalCalls: 3, workedCount: 1, failedCount: 2, noResultCount: 0, resultNotStoredCount: 0,
    });
    expect(summary.cost?.totalCostUsd).toBe(1.25);

    // Every diagnostic must be explicitly labeled as advisory (not an accepted finding)
    const codes = summary.diagnostics.map(d => d.code);
    expect(codes).toContain('REPEATED_TOOL_FAILURE');
    expect(codes).toContain('TOOL_RETRY_LOOP');
    expect(codes).toContain('UNPAIRED_TOOL_CALL');
    expect(codes).toContain('RESULT_NOT_STORED');
    for (const diag of summary.diagnostics) {
      expect(diag.message).toContain('Diagnostic observation (not an accepted finding)');
    }

    // Raw payloads never dumped into summary JSON or text
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('SUPER_SECRET_RAW_PROMPT_BODY');
    expect(serialized).not.toContain('RAW_TOOL_DUMP_PAYLOAD');
  });

  // Story: Summary uses its own 5,000 default rowCap rather than being shadowed by the scope resolver's 2,000 cap
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / PR #4092 (MF-4)
  // Catches: boundary.coverage.rowCap (2,000) silently capping summary scans below their 5,000 default
  it('uses summary default rowCap of 5,000 instead of inheriting scope 2,000 rowCap (MF-4)', async() => {
    let seenRowCap: number | undefined;
    const repo = fakeTelemetryRepo({ onNonCliParams: params => { seenRowCap = params.rowCap } });
    const summary = await new SessionSummaryService(repo).buildSummary(makeBoundary(), { includeCost: false });
    expect(seenRowCap).toBe(5_000);
    expect(summary.coverage.rowCap).toBe(5_000);
  });

  // Story: A child job that fails after the fixed through cutoff must not be flagged as unhealthy or completed in a pre-cutoff snapshot
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / PR #4092 (MF-5)
  // Catches: post-cutoff terminal job status leaking into pre-cutoff treeNodes or CHILD_JOB_UNHEALTHY diagnostics
  it('clamps post-cutoff child job status to running/queued and suppresses post-cutoff unhealthy diagnostics (MF-5)', async() => {
    const startedBeforeCutoff = Date.parse('2026-12-16T17:10:00.000Z');
    const failedAfterCutoff = Date.parse('2026-12-16T18:30:00.000Z');

    const scopeRepo: TelemetryScopeRepository = {
      findSeedAndDescendantGraph: async() => ({
        edges: [
          { threadId: 'parent-thread', jobId: null, parentThreadId: null, parentJobId: null, depth: 0 },
          { threadId: 'child-thread', jobId: 'job-post-cutoff', parentThreadId: 'parent-thread', parentJobId: null, depth: 1 },
        ],
        depthCapHit: false, rowCapHit: false, scannedRows: 2,
      }),
      fetchConversationMetadata: async() => [{
        id: 'parent-thread', threadId: 'parent-thread', backendThreadId: null, agentId: 'coding-manager',
        title: 'Epic B', summary: null, lastSummary: null, lastMessagePreview: null, url: null,
        status: 'active', createdAt: '2026-12-16T17:00:00.000Z', closedAt: null, lastActiveAt: null, walletOriginSql: false,
      }],
      fetchJobTaskMetadata: async() => [{
        jobId: 'job-post-cutoff', taskIndex: 0, threadId: 'child-thread', parentThreadId: 'parent-thread', parentJobId: null,
        agentId: 'sonnet-worker', label: 'Long worker', taskStatus: 'failed', jobStatus: 'failed',
        summary: null, stopReason: null, waitReason: null, jobError: 'timed out later', jobStopReason: null,
        createdAt: '2026-12-16T17:05:00.000Z', startedAtMs: startedBeforeCutoff,
        finishedAt: '2026-12-16T18:30:00.000Z', finishedAtMs: failedAfterCutoff, walletOriginSql: false,
      }],
      fetchWalletCursorStatus: async() => [],
    } as unknown as TelemetryScopeRepository;

    const resolved = await new TelemetryScopeResolver(scopeRepo).resolveLive({ seedIds: ['parent-thread'], through: THROUGH });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const childNode = resolved.value.treeNodes.find(n => n.threadId === 'child-thread');
    expect(childNode?.status).toBe('running');
    expect(childNode?.finishedAt).toBeNull();

    const summary = await new SessionSummaryService(fakeTelemetryRepo({
      jobRows: [{
        jobId: 'job-post-cutoff', taskIndex: 0, threadId: 'child-thread', parentThreadId: 'parent-thread', parentJobId: null,
        agentId: 'sonnet-worker', label: 'Long worker', taskStatus: 'failed', jobStatus: 'failed', completionStatus: null,
        summary: null, stopReason: null, waitReason: null, jobError: 'timed out later', jobStopReason: null,
        createdAt: '2026-12-16T17:05:00.000Z', startedAtMs: startedBeforeCutoff,
        finishedAt: '2026-12-16T18:30:00.000Z', finishedAtMs: failedAfterCutoff, returnedAtMs: null,
      }],
    })).buildSummary(resolved.value, { includeCost: false });

    expect(summary.diagnostics.some(d => d.code === 'CHILD_JOB_UNHEALTHY')).toBe(false);
  });

  // Story: Statement timeouts and row caps report honest partial coverage instead of crashing or silently truncating
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T11)
  // Catches: 57014 timeouts crashing summary or row caps omitting rows silently
  it('reports honest incomplete coverage when a source times out (57014) or hits rowCap', async() => {
    const timeoutErr = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const repo = fakeTelemetryRepo({ transcriptError: timeoutErr });

    const service = new SessionSummaryService(repo);
    const summary = await service.buildSummary(makeBoundary(), { includeCost: false });

    expect(summary.coverage.complete).toBe(false);
    expect(summary.coverage.timedOutSources).toContain('transcript_events');
    expect(summary.diagnostics.some(d => d.code === 'COVERAGE_INCOMPLETE')).toBe(true);
  });
});

describe('SessionTimelineService (T2, T4, MF-2)', () => {
  // Story: Timeline pagination walks the complete chronological sequence with fixed through cutoff, metadata-only defaults, zero cross-page duplicates, and zero post-cutoff leaks
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T2, T4, MF-2)
  // Catches: duplicate entries across pages, post-through concurrent writes leaking, or inputs/outputs dumped by default
  it('pages chronologically with fixed through cutoff, metadata-only defaults, zero duplicates, and unpaired CLI call handling', async() => {
    const rows: TranscriptTelemetryRow[] = [
      {
        rowId: '10', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
        eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:01:00.000Z',
        toolName: 'exec', callId: 'c1', argsPreview: 'secret-args-1', hasResult: true, resultPreview: 'big-output-1',
        outcome: { exitCode: 0 }, durationMs: 10, storage: null, errorText: null, statusText: null,
      },
      // Same timestamp tie with rowId 11 and 12 to test strict cursor tie-breaking (MF-2)
      {
        rowId: '11', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
        eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:02:00.000Z',
        toolName: 'read_file', callId: 'c2', argsPreview: 'args-2', hasResult: true, resultPreview: 'out-2',
        outcome: { ok: true }, durationMs: 5, storage: null, errorText: null, statusText: null,
      },
      {
        rowId: '12', threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: null,
        eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:02:00.000Z',
        toolName: 'edit_file', callId: 'c3', argsPreview: 'args-3', hasResult: true, resultPreview: 'out-3',
        outcome: { ok: true }, durationMs: 8, storage: null, errorText: null, statusText: null,
      },
      // Concurrent write AFTER `through` must NEVER leak into any page
      {
        rowId: '99', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
        eventType: 'tool_call', role: 'tool', at: '2026-12-16T18:05:00.000Z',
        toolName: 'exec', callId: 'c-after-cutoff', argsPreview: 'late', hasResult: true, resultPreview: 'late',
        outcome: { exitCode: 0 }, durationMs: 1, storage: null, errorText: null, statusText: null,
      },
    ];
    // T4: unpaired Codex item.started (worker crashed before item.completed)
    const cliRows: CliToolTelemetryRow[] = [
      {
        shape: 'codex_item', cliPhase: 'item.started', rowId: '13', subIndex: 0,
        threadId: 'child-thread', jobId: 'job-1', agentId: 'sonnet-worker', provider: 'codex',
        at: '2026-12-16T17:03:00.000Z', toolName: 'command_execution', callId: 'codex-unpaired-1',
        argsPreview: 'yarn test', hasResult: false, resultPreview: null, isError: false, outcome: null, errorText: null,
      },
    ];

    const service = new SessionTimelineService(fakeTelemetryRepo({ transcriptRows: rows, cliRows }));
    const codec = new TelemetryCursorCodec();
    const boundary = makeBoundary();

    const collectedIds: string[] = [];
    let afterCursor = null;
    let pages = 0;

    while (pages < 10) {
      pages += 1;
      const page = await service.readTimeline(boundary, { limit: 2, afterCursor });
      for (const entry of page.entries) {
        // Metadata-only by default: no argsPreview or resultPreview
        expect(entry.argsPreview).toBeNull();
        expect(entry.resultPreview).toBeNull();
        collectedIds.push(entry.actionId);
      }
      if (!page.hasMore) {
        expect(page.nextAfter).toBeNull();
        break;
      }
      expect(page.nextAfter).toBeTruthy();
      expect(page.nextAfter).toBe(page.nextCursor);
      const decoded = codec.decodeCursor(page.nextAfter);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) break;
      afterCursor = decoded.value;
    }

    // 4 events <= through (rowId 10, 11, 12, 13); rowId 99 excluded; zero duplicates
    expect(collectedIds).toHaveLength(4);
    expect(new Set(collectedIds).size).toBe(4);
    expect(collectedIds.some(id => id.includes(':99:'))).toBe(false);

    // Check unpaired CLI call marked no_result_recorded
    const fullPage = await service.readTimeline(boundary, { limit: 10, includeInputs: true, includeOutputs: true, outputLimit: 128 });
    const unpaired = fullPage.entries.find(e => e.callId === 'codex-unpaired-1');
    expect(unpaired?.outcome).toBe('no_result_recorded');
    expect(fullPage.entries[0].argsPreview).toBe('secret-args-1');
  });

  // risk: data accuracy — telemetry summaries must not count null or legacy stringified-null errors as failed tool calls.
  it('classifies null-like tool errors as worked and preserves explicit telemetry failures', async() => {
    const states = [
      { callId: 'error-json-null', outcome: { error: null }, expected: 'worked' },
      { callId: 'error-absent', outcome: {}, expected: 'worked' },
      { callId: 'error-legacy-null', outcome: { error: 'null' }, expected: 'worked' },
      { callId: 'error-real', outcome: { error: 'permission denied' }, expected: 'failed' },
      { callId: 'error-is-error', outcome: { isError: true }, expected: 'failed' },
      { callId: 'error-success-false', outcome: { success: false }, expected: 'failed' },
    ] as const;
    const transcriptRows: TranscriptTelemetryRow[] = states.map((state, index) => ({
      rowId: String(200 + index), threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: 'codex',
      eventType: 'tool_call', role: 'tool', at: `2026-12-16T17:${ String(20 + index).padStart(2, '0') }:00.000Z`,
      toolName: 'sulla-native/browse_tools', callId: state.callId, argsPreview: null, hasResult: true, resultPreview: null,
      outcome: state.outcome, durationMs: null, storage: null, errorText: null, statusText: null,
    }));
    const service = new SessionTimelineService(fakeTelemetryRepo({ transcriptRows }));

    const page = await service.readTimeline(makeBoundary(), { limit: 10 });
    const outcomes = new Map(page.entries.map(entry => [entry.callId, entry.outcome]));

    for (const state of states) expect(outcomes.get(state.callId)).toBe(state.expected);
  });

  // Story: Cross-page timeline pagination never re-emits chat-twin tool calls or chat messages already covered by transcript rows on an earlier page
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / PR #4092 (MF-2)
  // Catches: SQL cursor pushdown dropping earlier transcript rows needed to suppress duplicate chat twins on page 2
  it('preserves cross-page chat-twin and transcript-message deduplication when paging with afterCursor (MF-2)', async() => {
    const seenNonCliFloors: Array<string | null> = [];
    const transcriptRows: TranscriptTelemetryRow[] = [
      {
        rowId: '100', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
        eventType: 'message', role: 'user', at: '2026-12-16T17:00:00.000Z',
        toolName: null, callId: null, argsPreview: null, hasResult: false, resultPreview: null,
        outcome: null, durationMs: null, storage: null, errorText: null, statusText: null,
      },
      {
        rowId: '101', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
        eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:05:00.000Z',
        toolName: 'exec', callId: 'call-twin-1', argsPreview: null, hasResult: true, resultPreview: null,
        outcome: { exit_code: 0 }, durationMs: 20, storage: null, errorText: null, statusText: null,
      },
    ];
    const chatRows: ChatTelemetryRow[] = [
      // Chat twin of call-twin-1 5 seconds later — must be deduped even when page 2 starts at 17:05:00Z!
      {
        messageId: 'msg-twin', seq: '1', conversationId: 'parent-thread', threadId: 'parent-thread',
        transcriptThreadId: 'parent-thread', agentId: 'coding-manager', role: 'tool', kind: 'tool_call',
        at: '2026-12-16T17:05:05.000Z', toolName: 'exec', callId: 'tool_call-twin-1',
        argsPreview: null, hasResult: true, resultPreview: null, outcome: { exit_code: 0 }, errorText: null,
      },
      // Chat message on a thread that already has transcript messages — must be deduped on page 2 via fetchThreadsWithTranscriptMessages!
      {
        messageId: 'msg-dup-text', seq: '2', conversationId: 'parent-thread', threadId: 'parent-thread',
        transcriptThreadId: 'parent-thread', agentId: 'coding-manager', role: 'assistant', kind: 'message',
        at: '2026-12-16T17:10:00.000Z', toolName: null, callId: null,
        argsPreview: null, hasResult: false, resultPreview: null, outcome: null, errorText: null,
      },
    ];

    const repo = fakeTelemetryRepo({
      transcriptMessageThreads: new Set(['parent-thread']),
      transcriptRows,
      chatRows,
      onNonCliParams: params => { seenNonCliFloors.push(params.afterFloorIso ?? null) },
    });

    const service = new SessionTimelineService(repo);
    const codec = new TelemetryCursorCodec();
    const page1 = await service.readTimeline(makeBoundary(), { limit: 2 });
    expect(page1.entries.map(e => e.rowId)).toEqual(['100', '101']);

    const cursorAfter101 = codec.buildTranscriptCursor(Date.parse('2026-12-16T17:05:00.000Z'), '101', 'parent-thread', 0);
    const page2 = await service.readTimeline(makeBoundary(), { limit: 10, afterCursor: cursorAfter101 });

    // Lookback floor widened by CHAT_TWIN_WINDOW_MS (120s) before 17:05:00Z -> 17:03:00Z
    expect(seenNonCliFloors).toContain('2026-12-16T17:03:00.000Z');
    // Neither the chat twin nor the duplicate chat message leaks onto page 2
    expect(page2.entries).toEqual([]);
  });

  // Story: Trees with more than 25 threads maintain global chronological order across repository batches without dropping early events from later batches
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / PR #4092 (MF-3)
  // Catches: batch #1 exhausting rowCap and causing batch #2's earlier events to be skipped
  it('merges >25-thread repository batches in global chronological order without skipping early events from batch 2 (MF-3)', async() => {
    const threadIds = Array.from({ length: 30 }, (_, i) => `thread-${ String(i + 1).padStart(2, '0') }`);
    const fakeDb: SessionTelemetryDatabase = {
      withStatementTimeout: async(_ms, fn) => fn(),
      query:                async<T = any>(_sql: string, params?: unknown[]): Promise<T[]> => {
        const batchThreads = (params?.[0] as string[]) ?? [];
        const isSecondBatch = batchThreads.includes('thread-26');
        if (!isSecondBatch) {
          // Batch 1 (threads 1..25) has later timestamps (17:20..17:29)
          return Array.from({ length: 6 }, (_, i) => ({
            row_id:         String(200 + i),
            thread_id:      'thread-01',
            job_id:         null,
            agent_id:       'worker',
            provider:       null,
            event_type:     'tool_call',
            role:           'tool',
            at:             `2026-12-16T17:2${ i }:00.000Z`,
            tool_name:      'exec',
            call_id:        `b1-${ i }`,
            args_preview:   null,
            has_result:     true,
            result_preview: null,
            outcome:        { exit_code: 0 },
            duration_ms:    10,
            storage:        null,
            error_text:     null,
            status_text:    null,
          })) as unknown as T[];
        }
        // Batch 2 (threads 26..30) has EARLIER timestamps (17:01, 17:02) that MUST appear first!
        return [
          {
            row_id: '50', thread_id: 'thread-26', job_id: null, agent_id: 'worker', provider: null,
            event_type: 'tool_call', role: 'tool', at: '2026-12-16T17:01:00.000Z',
            tool_name: 'exec', call_id: 'b2-early-1', args_preview: null, has_result: true,
            result_preview: null, outcome: { exit_code: 0 }, duration_ms: 5, storage: null, error_text: null, status_text: null,
          },
          {
            row_id: '51', thread_id: 'thread-27', job_id: null, agent_id: 'worker', provider: null,
            event_type: 'tool_call', role: 'tool', at: '2026-12-16T17:02:00.000Z',
            tool_name: 'exec', call_id: 'b2-early-2', args_preview: null, has_result: true,
            result_preview: null, outcome: { exit_code: 0 }, duration_ms: 5, storage: null, error_text: null, status_text: null,
          },
        ] as unknown as T[];
      },
    };

    const repo = new SessionTelemetryRepository(fakeDb, 5_000, 25);
    const batchResult = await repo.fetchNonCliTranscriptEvents({
      threadIds,
      throughIso:        THROUGH,
      rowCap:            4,
      minPerBatch:       3,
      previewLimitChars: 0,
      walletPattern:     'crypto-wallet',
    });

    // Both batches contribute rows (batch 2's earlier rows 50 & 51 are NOT starved by batch 1!)
    expect(batchResult.rows.map(r => r.rowId)).toEqual(expect.arrayContaining(['50', '51', '200', '201']));
    expect(batchResult.rowCapHit).toBe(true);

    // And end-to-end through SessionTimelineService, global chronological order leads with batch 2's 17:01 & 17:02!
    const multiThreadBoundary = makeBoundary({
      resolvedThreadIds:  threadIds,
      canonicalThreadMap: Object.fromEntries(threadIds.map(id => [id, id])),
    });
    const timeline = await new SessionTimelineService(fakeTelemetryRepo({
      transcriptRows: [...batchResult.rows],
    })).readTimeline(multiThreadBoundary, { limit: 4 });
    expect(timeline.entries.map(e => e.rowId)).toEqual(['50', '51', '200', '201']);
  });
});

describe('SessionActionDetailService (T3, T4, T9)', () => {
  const codec = new TelemetryCursorCodec();

  // Story: Inspecting a single action honors includeInputs/includeOutputs, enforces UTF-8 outputLimit with marker, and marks unpaired or storage-truncated results explicitly
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T3, T4)
  // Catches: unbounded payload dumps, ignored include flags, or mislabeling unpaired/storage-truncated calls as worked
  it('returns bounded UTF-8 inputs/outputs, respects flags, and distinguishes no_result_recorded vs result_not_stored', async() => {
    const bigEmojiResult = '🎉'.repeat(50); // 200 UTF-8 bytes
    const repo = fakeTelemetryRepo({
      singleTranscript: {
        '42': {
          rowId: '42', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:10:00.000Z',
          rawEvent: {
            toolName:   'exec',
            toolCallId: 'call-42',
            args:       { command: 'echo hello' },
            result:     bigEmojiResult,
          },
        },
        '43': {
          rowId: '43', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:11:00.000Z',
          rawEvent: { toolName: 'exec', toolCallId: 'call-43', args: { command: 'hanging-cmd' } },
        },
        '44': {
          rowId: '44', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:12:00.000Z',
          rawEvent: {
            toolName:           'exec',
            toolCallId:         'call-44',
            args:               { command: 'cat huge.log' },
            _transcript_storage: { truncated: true, original_byte_size: 500_000 },
          },
        },
      },
    });

    const service = new SessionActionDetailService(repo);
    const makeReq = (rowId: string, includeInputs: boolean, includeOutputs: boolean, outputLimit = 80) => {
      const actionId = codec.encodeActionId({ source: 'transcript', rowId, subIndex: 0, canonicalThreadId: 'parent-thread' });
      const parsed = codec.decodeActionId(actionId);
      if (!parsed.ok) throw new Error('bad actionId');
      return {
        actionId,
        parsedActionId: parsed.value,
        scopeName:      null,
        seedIds:        [],
        through:        THROUGH,
        includeInputs,
        includeOutputs,
        outputLimit,
      };
    };

    // Bounded output with multi-byte UTF-8 cap
    const detail = await service.getActionDetail(makeReq('42', false, true, 80), makeBoundary());
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    expect(detail.value.outcome).toBe('worked');
    expect(detail.value.args).toBeNull();
    expect(detail.value.result?.truncated).toBe(true);
    expect(detail.value.result?.returnedBytes).toBeLessThanOrEqual(80);
    expect(detail.value.result?.truncationMarker).toContain('truncated');

    // Unpaired crashed call -> no_result_recorded
    const unpaired = await service.getActionDetail(makeReq('43', true, true, 256), makeBoundary());
    expect(unpaired.ok).toBe(true);
    if (unpaired.ok) {
      expect(unpaired.value.outcome).toBe('no_result_recorded');
      expect(unpaired.value.result).toBeNull();
      const text = new SessionTelemetryFormatter().formatActionDetail(unpaired.value, 'text');
      expect(text).toContain('no result recorded');
    }

    // Storage-truncated call -> result_not_stored
    const unstored = await service.getActionDetail(makeReq('44', true, true, 256), makeBoundary());
    expect(unstored.ok).toBe(true);
    if (unstored.ok) {
      expect(unstored.value.outcome).toBe('result_not_stored');
      expect(unstored.value.result).toBeNull();
    }
  });
});

describe('Crypto-wallet seal & TelemetryScopeResolver (T9, MF-1, MF-5)', () => {
  // Story: Crypto-wallet threads, descendants, tool calls, and aliases never appear in telemetry and return identical NOT_FOUND as nonexistent IDs
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T9, MF-1)
  // Catches: wallet thread/title/callId leaks, existence oracle differences, or alias-bypass on action detail
  it('excludes wallet-origin threads and descendants in scope resolver and returns identical NOT_FOUND for wallet vs nonexistent seeds', async() => {
    const scopeRepoStub: Pick<
      TelemetryScopeRepository,
      'findSeedAndDescendantGraph' | 'fetchConversationMetadata' | 'fetchJobTaskMetadata' | 'fetchWalletCursorStatus'
    > = {
      findSeedAndDescendantGraph: async({ seedIds }: ScopeGraphQueryParams) => {
        if (seedIds.includes('does-not-exist')) {
          return { edges: [], depthCapHit: false, rowCapHit: false, scannedRows: 0 };
        }
        if (seedIds.includes('wallet-only-seed')) {
          return {
            edges: [{ threadId: 'wallet-only-seed', jobId: null, parentThreadId: null, parentJobId: null, depth: 0 }],
            depthCapHit: false, rowCapHit: false, scannedRows: 1,
          };
        }
        const edges: ScopeGraphEdgeRow[] = [
          { threadId: 'safe-parent', jobId: null, parentThreadId: null, parentJobId: null, depth: 0 },
          { threadId: 'wallet-child', jobId: 'job-wallet', parentThreadId: 'safe-parent', parentJobId: null, depth: 1 },
          { threadId: 'wallet-grandchild', jobId: 'job-grandchild', parentThreadId: 'wallet-child', parentJobId: 'job-wallet', depth: 2 },
        ];
        return { edges, depthCapHit: false, rowCapHit: false, scannedRows: edges.length };
      },
      fetchConversationMetadata: async(threadIds: readonly string[]): Promise<ScopeConversationRow[]> => {
        const rows: ScopeConversationRow[] = [];
        if (threadIds.includes('safe-parent')) {
          rows.push({
            id: 'safe-parent', threadId: 'safe-parent', backendThreadId: null, agentId: 'sulla',
            title: 'Build telemetry', summary: null, lastSummary: null, lastMessagePreview: null,
            url: null, status: 'active', createdAt: '2026-12-16T17:00:00.000Z', closedAt: null, lastActiveAt: null,
            walletOriginSql: false,
          });
        }
        if (threadIds.includes('wallet-only-seed')) {
          rows.push({
            id: 'wallet-only-seed', threadId: 'wallet-only-seed', backendThreadId: null, agentId: 'sulla',
            title: 'Wallet session', summary: null, lastSummary: null, lastMessagePreview: null,
            url: 'http://localhost:4777/wallet', status: 'active', createdAt: '2026-12-16T17:00:00.000Z', closedAt: null, lastActiveAt: null,
            walletOriginSql: false, // Node-side TelemetryWalletGuard must catch http://localhost:4777/wallet even if SQL flag is false!
          });
        }
        return rows;
      },
      fetchJobTaskMetadata: async(): Promise<ScopeJobTaskRow[]> => [
        {
          jobId: 'job-wallet', taskIndex: 0, threadId: 'wallet-child', parentThreadId: 'safe-parent', parentJobId: null,
          agentId: 'worker', label: 'Inspect http://127.0.0.1:4777/balances', taskStatus: 'completed', jobStatus: 'completed',
          summary: null, stopReason: null, waitReason: null, jobError: null, jobStopReason: null,
          createdAt: '2026-12-16T17:05:00.000Z', startedAtMs: null, finishedAt: '2026-12-16T17:06:00.000Z', finishedAtMs: null,
          walletOriginSql: false, // Node-side TelemetryWalletGuard catches 127.0.0.1:4777
        },
        {
          jobId: 'job-grandchild', taskIndex: 0, threadId: 'wallet-grandchild', parentThreadId: 'wallet-child', parentJobId: 'job-wallet',
          agentId: 'worker', label: 'Follow-up step', taskStatus: 'completed', jobStatus: 'completed',
          summary: null, stopReason: null, waitReason: null, jobError: null, jobStopReason: null,
          createdAt: '2026-12-16T17:06:00.000Z', startedAtMs: null, finishedAt: '2026-12-16T17:07:00.000Z', finishedAtMs: null,
          walletOriginSql: false,
        },
      ],
      fetchWalletCursorStatus: async(): Promise<ScopeWalletCursorRow[]> => [],
    };
    const scopeRepo = scopeRepoStub as unknown as TelemetryScopeRepository;

    const resolver = new TelemetryScopeResolver(scopeRepo);

    // Mixed parent + wallet child + grandchild -> both wallet child and its descendant are pruned
    const mixed = await resolver.resolveLive({ seedIds: ['safe-parent'], through: THROUGH });
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.value.resolvedThreadIds).toEqual(['safe-parent']);
      expect(mixed.value.resolvedJobIds).toEqual([]);
      expect(JSON.stringify(mixed.value)).not.toContain('wallet');
    }

    // Zero existence leak: nonexistent seed and purely wallet-origin seed return identical NOT_FOUND
    const missing = await resolver.resolveLive({ seedIds: ['does-not-exist'], through: THROUGH });
    const walletOnly = await resolver.resolveLive({ seedIds: ['wallet-only-seed'], through: THROUGH });
    expect(missing).toEqual(walletOnly);
    expect(walletOnly).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  // Story: Action detail refuses wallet-sealed calls (exact, tool_ prefix, -suffix) and wallet-origin threads with generic NOT_FOUND
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T9, MF-1)
  // Catches: direct actionId lookup exposing a wallet tool call or wallet thread
  it('returns generic NOT_FOUND for wallet-sealed tool calls and wallet-origin threads on action detail', async() => {
    const codec = new TelemetryCursorCodec();
    const repo = fakeTelemetryRepo({
      singleTranscript: {
        '70': {
          rowId: '70', threadId: 'parent-thread', jobId: null, agentId: 'sulla', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:10:00.000Z',
          rawEvent: { toolName: 'exec', toolCallId: 'prefix-call-secret-99', args: { x: 1 }, result: { ok: true } },
        },
      },
      walletContext: {
        walletOriginDetected: false,
        aliases:              ['parent-thread', 'backend-alias-1'],
        walletCallIds:        ['call-secret-99'], // suffix match must block prefix-call-secret-99
      },
    });

    const service = new SessionActionDetailService(repo);
    const actionId = codec.encodeActionId({ source: 'transcript', rowId: '70', subIndex: 0, canonicalThreadId: 'parent-thread' });
    const parsed = codec.decodeActionId(actionId);
    if (!parsed.ok) throw new Error('bad actionId');

    const walletBlocked = await service.getActionDetail({
      actionId, parsedActionId: parsed.value, scopeName: null, seedIds: [], through: THROUGH,
      includeInputs: true, includeOutputs: true, outputLimit: 1024,
    }, null);
    const missing = await service.getActionDetail({
      actionId: codec.encodeActionId({ source: 'transcript', rowId: '9999', subIndex: 0, canonicalThreadId: 'parent-thread' }),
      parsedActionId: { v: 1, source: 'transcript', rowId: '9999', subIndex: 0, canonicalThreadId: 'parent-thread' },
      scopeName: null, seedIds: [], through: THROUGH,
      includeInputs: true, includeOutputs: true, outputLimit: 1024,
    }, null);

    expect(walletBlocked).toEqual(missing);
    expect(walletBlocked).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('SessionTelemetryFacade & RecallConversationsWorker (T12 & Epic C DI hook)', () => {
  // Story: SessionTelemetryFacade supports an injected FrozenScopeResolver for Epic C across summary, timeline, action, and cost, and RecallConversationsWorker keeps legacy actions working
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T12)
  // Catches: broken Epic C frozen-scope injection seam, invalid format handling, or regressions in recall_conversations list/search/read
  it('resolves Epic C frozen scopes via injected FrozenScopeResolver and preserves recall_conversations actions', async() => {
    const frozenBoundary = makeBoundary({
      boundaryKind: 'frozen_scope',
      scopeName:    'epic-b-snap',
      seedIds:      ['parent-thread'],
    });
    const frozenResolver: FrozenScopeResolver = {
      resolveFrozenScope: vi.fn(async(name: string): Promise<TelemetryResult<TelemetryBoundary>> => {
        if (name === 'epic-b-snap') return { ok: true, value: frozenBoundary };
        return { ok: false, error: { code: 'NOT_FOUND', message: 'Not found', field: 'scope' } };
      }),
    };

    const repo = fakeTelemetryRepo({
      transcriptRows: [
        {
          rowId: '50', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:10:00.000Z',
          toolName: 'exec', callId: 'c50', argsPreview: null, hasResult: true, resultPreview: null,
          outcome: { exitCode: 0 }, durationMs: 25, storage: null, errorText: null, statusText: null,
        },
      ],
      singleTranscript: {
        '50': {
          rowId: '50', threadId: 'parent-thread', jobId: null, agentId: 'coding-manager', provider: null,
          eventType: 'tool_call', role: 'tool', at: '2026-12-16T17:10:00.000Z',
          rawEvent: { toolName: 'exec', toolCallId: 'c50', args: { cmd: 'ls' }, result: 'ok' },
        },
      },
    });

    const fakeCostReader: SessionCostReader = {
      readCost: async(b) => ({
        boundaryKind: b.boundaryKind, scopeName: b.scopeName, through: b.through,
        pricingReferenceTime: b.pricingContext.referenceTime, totalCostUsd: 0.42, totalCacheSavingsUsd: 0,
        tokens: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1500 },
        pricedCalls: 1, unpricedCalls: 0, contributors: [], byModel: [], byProvider: [], unitEconomics: null,
        coverage: b.coverage,
      }),
    };

    const facade = new SessionTelemetryFacade(
      undefined,
      undefined,
      undefined,
      fakeCostReader as any,
      new SessionSummaryService(repo, new SessionTimelineNormalizer(), new TelemetryWalletGuard(), fakeCostReader),
      new SessionTimelineService(repo),
      new SessionActionDetailService(repo),
      new TelemetryWalletGuard(),
      frozenResolver,
    );

    const emptyHistory = { listRecentConversations: async() => ({ threads: [], scanCapped: false }), readConversation: async() => [] } as any;
    const emptySearch = { searchInput: async() => ({ ok: false, message: 'Provide query' }) } as any;
    const tool = new RecallConversationsWorker(emptyHistory, undefined, emptySearch, facade, new SessionTelemetryFormatter());

    // Summary via frozen scope (json + text)
    const sumJson = await (tool as any)._validatedCall({ action: 'summary', scope: 'epic-b-snap', format: 'json' });
    expect(sumJson.successBoolean).toBe(true);
    expect(JSON.parse(sumJson.responseString)).toMatchObject({ ok: true, action: 'summary', boundaryKind: 'frozen_scope', scopeName: 'epic-b-snap' });

    const sumText = await (tool as any)._validatedCall({ action: 'summary', scope: 'epic-b-snap', format: 'text' });
    expect(sumText.successBoolean).toBe(true);
    expect(sumText.responseString).toContain('scope=epic-b-snap');

    // Timeline via frozen scope
    const tl = await (tool as any)._validatedCall({ action: 'timeline', scope: 'epic-b-snap' });
    expect(tl.successBoolean).toBe(true);
    const tlParsed = JSON.parse(tl.responseString);
    expect(tlParsed.entries).toHaveLength(1);

    // Action detail via frozen scope
    const act = await (tool as any)._validatedCall({ action: 'action', scope: 'epic-b-snap', actionId: tlParsed.entries[0].actionId });
    expect(act.successBoolean).toBe(true);
    expect(JSON.parse(act.responseString)).toMatchObject({ ok: true, action: 'action', outcome: 'worked' });

    // Cost via frozen scope
    const cost = await (tool as any)._validatedCall({ action: 'cost', scope: 'epic-b-snap' });
    expect(cost.successBoolean).toBe(true);
    expect(JSON.parse(cost.responseString)).toMatchObject({ ok: true, action: 'cost', scopeName: 'epic-b-snap', totalCostUsd: 0.42 });

    // Invalid format returns INVALID_OPTION cleanly
    const badFmt = await (tool as any)._validatedCall({ action: 'cost', scope: 'epic-b-snap', format: 'xml' });
    expect(badFmt.successBoolean).toBe(false);
    expect(JSON.parse(badFmt.responseString)).toMatchObject({ ok: false, error: { code: 'INVALID_OPTION' } });

    // Legacy list/read/search still work unchanged
    const listRes = await (tool as any)._validatedCall({ action: 'list', limit: 5 });
    expect(listRes.successBoolean).toBe(true);
    const readRes = await (tool as any)._validatedCall({ action: 'read', id: 'nonexistent' });
    expect(readRes.successBoolean).toBe(true);
    const searchRes = await (tool as any)._validatedCall({ action: 'search' });
    expect(searchRes.successBoolean).toBe(false);

    // Explicitly unconfigured FrozenScopeResolver (null) returns structured NOT_FOUND without touching Postgres
    // (Under Epic C Story 4, omitted 9th arg defaults to Postgres-backed FrozenScopeService.)
    const unconfiguredFacade = new SessionTelemetryFacade(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      null,
    );
    const missingStore = await unconfiguredFacade.getSummary({ scope: 'epic-b-snap' });
    expect(missingStore).toMatchObject({ ok: false, error: { code: 'NOT_FOUND', field: 'scope' } });
  });
});
