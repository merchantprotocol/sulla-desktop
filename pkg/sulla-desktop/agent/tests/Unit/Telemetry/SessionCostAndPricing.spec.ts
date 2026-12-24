// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app:         { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false },
  safeStorage: {},
}));

vi.mock('@pkg/agent/database/RedisClient', () => ({
  redisClient: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue('OK') },
}));

const usageSummary = vi.hoisted(() => ({ build: null as null | ((hours: number, profileId: string, provider?: string) => Promise<unknown>) }));
const settingsStore = new Map<string, unknown>();
const meterableStore: Array<Record<string, any>> = [];

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(key: string, fallback: unknown) => (settingsStore.has(key) ? settingsStore.get(key) : fallback)),
    set: vi.fn(async(key: string, value: unknown) => { settingsStore.set(key, value) }),
  },
}));

// The summary reads the provider_usage_records ledger (a table); this spec backs it with an in-process Postgres.
vi.mock('@pkg/agent/usage/providerUsage', async(importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getUsageSummary: (hours: number, profileId: string, provider?: string) => usageSummary.build!(hours, profileId, provider),
}));

vi.mock('@pkg/agent/database/models/MeterableUsageModel', () => ({
  MeterableUsageModel: { records: vi.fn(async() => meterableStore) },
}));

import { PGlite } from '@electric-sql/pglite';
import { ProviderUsageRecordRepository } from '@pkg/agent/app/Repositories/ProviderUsageRecordRepository';
import { ProviderUsageRepository } from '@pkg/agent/app/Repositories/ProviderUsageRepository';
import { USAGE_PROVIDER_REGISTRY } from '@pkg/agent/app/Providers/ProviderUsageServiceProvider';
import { UsageAggregator } from '@pkg/agent/app/Services/ProviderUsage/UsageAggregator';
import { UsageSummaryBuilder } from '@pkg/agent/app/Services/ProviderUsage/UsageSummaryBuilder';
import { MeterableUsageNormalizer, UsageSourceNormalizerRegistry } from '@pkg/agent/app/Services/ProviderUsage/UsageSourceStrategies';
import { PricingCatalog } from '@pkg/agent/app/Services/ProviderUsage/PricingCatalog';
import { UsageTokenSplit } from '@pkg/agent/app/Services/ProviderUsage/UsageTokenSplit';
import { UsageRecordCodec } from '@pkg/agent/app/Services/ProviderUsage/UsageRecordCodec';
import {
  SessionCostRepository,
  type CliUsageQueryParams,
  type CliUsageTranscriptRow,
  type CostSourceBatchResult,
  type LlmCallQueryParams,
  type LlmCallTranscriptRow,
  type PrecedingAssistantModelQueryParams,
  type PrecedingAssistantModelRow,
  type SessionCostDataStore,
  type SettingsThreadUsageRow,
  type SettingsUsageFallbackQueryParams,
} from '@pkg/agent/database/models/SessionCostRepository';
import { ClaudeCodeService } from '@pkg/agent/languagemodels/ClaudeCodeService';
import { SessionCostService } from '@pkg/agent/services/telemetry/SessionCostService';
import type {
  NormalizedOutcomeInventory,
  TelemetryBoundary,
} from '@pkg/agent/services/telemetry/TelemetryTypes';
import { ModelsUsageWorker } from '@pkg/agent/tools/models/usage';

function makeBoundary(overrides: Partial<TelemetryBoundary> = {}): TelemetryBoundary {
  const catalog = new PricingCatalog();
  const through = overrides.through ?? '2026-12-16T18:00:00.000Z';
  return {
    boundaryKind:        'live',
    scopeName:           null,
    seedIds:             ['parent-thread'],
    resolvedThreadIds:   ['parent-thread', 'child-claude', 'child-codex'],
    resolvedJobIds:      ['job-child-1', 'job-child-2'],
    canonicalThreadMap:  {
      'parent-thread': 'parent-thread',
      'child-claude':  'child-claude',
      'child-codex':   'child-codex',
    },
    treeNodes: [
      {
        threadId:       'parent-thread',
        jobId:          null,
        parentThreadId: null,
        parentJobId:    null,
        agentId:        'coding-manager',
        label:          'Epic B manager',
        status:         'active',
        createdAt:      '2026-12-16T17:00:00.000Z',
        finishedAt:     null,
        depth:          0,
      },
      {
        threadId:       'child-claude',
        jobId:          'job-child-1',
        parentThreadId: 'parent-thread',
        parentJobId:    null,
        agentId:        'sonnet-worker',
        label:          'Build cost service',
        status:         'completed',
        createdAt:      '2026-12-16T17:05:00.000Z',
        finishedAt:     '2026-12-16T17:20:00.000Z',
        depth:          1,
      },
      {
        threadId:       'child-codex',
        jobId:          'job-child-2',
        parentThreadId: 'parent-thread',
        parentJobId:    null,
        agentId:        'codex-sol-worker',
        label:          'Write SQL repo',
        status:         'completed',
        createdAt:      '2026-12-16T17:10:00.000Z',
        finishedAt:     '2026-12-16T17:30:00.000Z',
        depth:          1,
      },
    ],
    through,
    throughTranscriptId: null,
    pricingContext:      {
      ...catalog.snapshot(),
      referenceTime: through,
    },
    outcomeInventory: null,
    coverage:         {
      complete:        true,
      truncated:       false,
      capsHit:         [],
      scannedRows:     3,
      threadCount:     3,
      threadCap:       500,
      depthCap:        8,
      rowCap:          2_000, // deliberately 2,000 from scope resolver to test MF-4 non-shadowing
      timedOutSources: [],
      fallbackThreads: [],
      notes:           [],
    },
    ...overrides,
  };
}

function makeFakeCostStore(data: {
  cliRows?: CliUsageTranscriptRow[];
  assistantRows?: PrecedingAssistantModelRow[];
  llmRows?: LlmCallTranscriptRow[];
  settingsRows?: SettingsThreadUsageRow[];
  cliError?: Error;
  cliTruncated?: boolean;
  onCliParams?: (params: CliUsageQueryParams) => void;
  onLlmParams?: (params: LlmCallQueryParams) => void;
} = {}): SessionCostDataStore {
  return {
    async fetchCliUsageEvents(params: CliUsageQueryParams): Promise<CostSourceBatchResult<CliUsageTranscriptRow>> {
      data.onCliParams?.(params);
      if (data.cliError) throw data.cliError;
      const rows = data.cliRows ?? [];
      return { rows, scannedRows: rows.length, truncated: Boolean(data.cliTruncated), timedOut: false };
    },
    async fetchPrecedingAssistantModels(_params: PrecedingAssistantModelQueryParams): Promise<CostSourceBatchResult<PrecedingAssistantModelRow>> {
      const rows = data.assistantRows ?? [];
      return { rows, scannedRows: rows.length, truncated: false, timedOut: false };
    },
    async fetchLlmCallResponses(params: LlmCallQueryParams): Promise<CostSourceBatchResult<LlmCallTranscriptRow>> {
      data.onLlmParams?.(params);
      const rows = data.llmRows ?? [];
      return { rows, scannedRows: rows.length, truncated: false, timedOut: false };
    },
    async fetchSettingsThreadUsageFallback(_params: SettingsUsageFallbackQueryParams): Promise<CostSourceBatchResult<SettingsThreadUsageRow>> {
      const rows = data.settingsRows ?? [];
      return { rows, scannedRows: rows.length, truncated: false, timedOut: false };
    },
  };
}

describe('SessionCostService (T5, T6, T7, T8, MF-4)', () => {
  // Story: Cost reports roll up tokens and API-equivalent USD across a parent and its child workers with top contributors, pricing provenance, coverage, and cost default rowCap of 20,000
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T5, MF-4)
  // Catches: missing child rollup, wrong USD/token math, scope 2,000 rowCap shadowing cost 20,000 rowCap, or missing pricing provenance
  it('rolls up parent + descendant costs, reports pricing provenance & coverage, and preserves default 20,000 cost rowCap (MF-4)', async() => {
    let seenCliRowCap: number | undefined;
    let seenLlmRowCap: number | undefined;

    const store = makeFakeCostStore({
      onCliParams: params => { seenCliRowCap = params.rowCap },
      onLlmParams: params => { seenLlmRowCap = params.rowCap },
      cliRows:     [
        {
          id:              '100',
          threadId:        'child-claude',
          provider:        'claude-code',
          model:           'default', // generic placeholder must be ignored
          eventAt:         '2026-12-16T17:06:00.000Z',
          cliSessionId:    'sess-c1',
          cliEventType:    'system',
          cliEventSubtype: 'init',
          eventModel:      'claude-sonnet-4-5',
          eventUsage:      null,
          modelUsageKeys:  null,
        },
        {
          id:              '101',
          threadId:        'child-claude',
          provider:        'claude-code',
          model:           'claude-code',
          eventAt:         '2026-12-16T17:10:00.000Z',
          cliSessionId:    'sess-c1',
          cliEventType:    'result',
          cliEventSubtype: 'success',
          eventModel:      null,
          eventUsage:      {
            input_tokens:                100_000,
            output_tokens:               20_000,
            cache_read_input_tokens:     50_000,
            cache_creation_input_tokens: 10_000,
          },
          modelUsageKeys:  ['claude-sonnet-4-5'],
        },
        // Codex cumulative turn 1 & turn 2 using input_tokens_details.cached_tokens fallback (PR #4091)
        {
          id:              '200',
          threadId:        'child-codex',
          provider:        'codex',
          model:           'gpt-6-sol',
          eventAt:         '2026-12-16T17:12:00.000Z',
          cliSessionId:    'sess-x1',
          cliEventType:    'turn.completed',
          cliEventSubtype: null,
          eventModel:      'gpt-6-sol',
          eventUsage:      {
            input_tokens:        200_000,
            input_tokens_details: { cached_tokens: 100_000 },
            output_tokens:       10_000,
            reasoning_output_tokens: 4_000, // already included in output_tokens; must NOT be double-added
          },
          modelUsageKeys:  null,
        },
        {
          id:              '201',
          threadId:        'child-codex',
          provider:        'codex',
          model:           'gpt-6-sol',
          eventAt:         '2026-12-16T17:15:00.000Z',
          cliSessionId:    'sess-x1',
          cliEventType:    'turn.completed',
          cliEventSubtype: null,
          eventModel:      'gpt-6-sol',
          eventUsage:      {
            input_tokens:        300_000, // +100k delta
            input_tokens_details: { cached_tokens: 150_000 }, // +50k cached delta -> 50k fresh + 50k cached
            output_tokens:       20_000, // +10k delta
            reasoning_output_tokens: 8_000,
          },
          modelUsageKeys:  null,
        },
      ],
      // Parent thread uses Antigravity via llm_call
      llmRows: [
        {
          id:               '300',
          threadId:         'parent-thread',
          responseProvider: 'antigravity',
          requestProvider:  null,
          model:            'gemini-4-neon',
          eventAt:          '2026-12-16T17:02:00.000Z',
          promptTokens:     100_000,
          completionTokens: 10_000,
          tokensUsed:       110_000,
        },
      ],
    });

    const service = new SessionCostService(store);
    const boundary = makeBoundary();
    const report = await service.readCost(boundary);

    // MF-4: cost rowCap defaults to 20,000, not shadowed by scope's 2,000
    expect(seenCliRowCap).toBe(SessionCostRepository.DEFAULT_ROW_CAP);
    expect(seenLlmRowCap).toBe(SessionCostRepository.DEFAULT_ROW_CAP);
    expect(report.coverage.rowCap).toBe(20_000);

    // Token math check:
    // Claude: 100k fresh + 50k cacheRead + 10k cacheWrite + 20k output = 180k
    //   cost = 0.1*3 + 0.05*0.3 + 0.01*3.75 + 0.02*15 = 0.3 + 0.015 + 0.0375 + 0.3 = 0.6525
    // Codex cumulative total: 300k input (150k cached -> 150k fresh, 150k cacheRead) + 20k output = 320k
    //   cost (gpt-6-sol: 2.5/15/0.25) = 0.15*2.5 + 0.15*0.25 + 0.02*15 = 0.375 + 0.0375 + 0.3 = 0.7125
    // Parent (gemini-4-neon: 1.25/10/0.125): 100k fresh + 10k output = 110k
    //   cost = 0.1*1.25 + 0.01*10 = 0.225
    expect(report.tokens.totalTokens).toBe(610_000);
    expect(report.totalCostUsd).toBeCloseTo(1.59, 6);
    expect(report.pricedCalls).toBe(4);
    expect(report.unpricedCalls).toBe(0);

    // Top contributors sorted descending by costUsd: child-codex ($0.7125), child-claude ($0.6525), parent-thread ($0.225)
    expect(report.contributors.map(c => c.canonicalThreadId)).toEqual(['child-codex', 'child-claude', 'parent-thread']);
    expect(report.contributors[0]).toMatchObject({ jobId: 'job-child-2', agentId: 'codex-sol-worker', model: 'gpt-6-sol' });
    expect(report.contributors[1]).toMatchObject({ jobId: 'job-child-1', agentId: 'sonnet-worker', model: 'claude-sonnet-4-5' });

    // Provenance & coverage tiers
    expect(report.pricingReferenceTime).toBe(boundary.through);
    expect(report.pricingCatalogVersion).toBe(boundary.pricingContext.version);
    expect(report.pricingCatalogHash).toBe(boundary.pricingContext.hash);
    expect(report.pricingCoverage).toMatchObject({
      pricedTokens:      610_000,
      unpricedTokens:    0,
      pricedCoveragePct: 100,
      unpricedModels:    [],
      tiers:             {
        published_list:    180_000,
        family_equivalent: 430_000,
        unpriced:          0,
      },
    });
  });

  // Story: Overlapping selections and CLI/LLM overlap never double-count a thread's usage, and settings fallback only applies to un-transcripted threads
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T6)
  // Catches: duplicate counting when parent+child aliases overlap or when CLI usage is also echoed as an llm_call row
  it('deduplicates canonical aliases, suppresses CLI-provider llm_call duplicates, and uses settings fallback only for un-transcripted threads', async() => {
    const store = makeFakeCostStore({
      cliRows: [
        {
          id:              '10',
          threadId:        'conv-alias-1',
          provider:        'claude-code',
          model:           null,
          eventAt:         '2026-12-16T17:10:00.000Z',
          cliSessionId:    's1',
          cliEventType:    'result',
          cliEventSubtype: 'success',
          eventModel:      'haiku',
          eventUsage:      { input_tokens: 10_000, output_tokens: 2_000 },
          modelUsageKeys:  null,
        },
        // Same row ID returned again from overlapping batch/alias query must count once
        {
          id:              '10',
          threadId:        'canonical-thread-1',
          provider:        'claude-code',
          model:           null,
          eventAt:         '2026-12-16T17:10:00.000Z',
          cliSessionId:    's1',
          cliEventType:    'result',
          cliEventSubtype: 'success',
          eventModel:      'haiku',
          eventUsage:      { input_tokens: 10_000, output_tokens: 2_000 },
          modelUsageKeys:  null,
        },
      ],
      llmRows: [
        // CLI provider echo on same canonical thread must be suppressed
        {
          id:               '11',
          threadId:         'canonical-thread-1',
          responseProvider: 'claude-code',
          requestProvider:  null,
          model:            'haiku',
          eventAt:          '2026-12-16T17:10:01.000Z',
          promptTokens:     10_000,
          completionTokens: 2_000,
          tokensUsed:       12_000,
        },
        // Non-CLI provider call (grok) on same canonical thread MUST still be kept
        {
          id:               '12',
          threadId:         'canonical-thread-1',
          responseProvider: 'grok',
          requestProvider:  null,
          model:            'grok-code-fast',
          eventAt:          '2026-12-16T17:11:00.000Z',
          promptTokens:     5_000,
          completionTokens: 1_000,
          tokensUsed:       6_000,
        },
      ],
      settingsRows: [
        {
          property:        SessionCostRepository.settingsKeyForThread('antigravity-thread'),
          queriedThreadId: 'antigravity-thread',
          rawValue:        JSON.stringify({
            version:          1,
            threadId:         'antigravity-thread',
            providers:        ['antigravity'],
            model:            'gemini-4-neon',
            freshInputTokens: 40_000,
            outputTokens:     5_000,
            turns:            2,
          }),
        },
      ],
    });

    const boundary = makeBoundary({
      resolvedThreadIds:  ['conv-alias-1', 'canonical-thread-1', 'antigravity-thread'],
      resolvedJobIds:     [],
      canonicalThreadMap: {
        'conv-alias-1':       'canonical-thread-1',
        'canonical-thread-1': 'canonical-thread-1',
        'antigravity-thread': 'antigravity-thread',
      },
      treeNodes: [
        {
          threadId: 'canonical-thread-1', jobId: null, parentThreadId: null, parentJobId: null,
          agentId: 'sulla', label: 'Primary', status: 'active', createdAt: '2026-12-16T17:00:00.000Z', finishedAt: null, depth: 0,
        },
        {
          threadId: 'antigravity-thread', jobId: 'job-ag', parentThreadId: 'canonical-thread-1', parentJobId: null,
          agentId: 'antigravity-worker', label: 'Fallback worker', status: 'completed', createdAt: '2026-12-16T17:01:00.000Z', finishedAt: null, depth: 1,
        },
      ],
    });

    const report = await new SessionCostService(store).readCost(boundary);
    // 12,000 (haiku cli) + 6,000 (grok llm) + 45,000 (antigravity fallback) = 63,000
    expect(report.tokens.totalTokens).toBe(63_000);
    expect(report.coverage.fallbackThreads).toEqual(['antigravity-thread']);
  });

  // Story: Cost per accepted outcome computes exact averages when priced outcomes exist, returns null when zero outcomes are accepted, and returns null instead of $0.00 when 100% of usage is unpriced
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T5, T7)
  // Catches: division by zero producing Infinity/NaN/$0, or 100%-unpriced usage falsely reporting $0.00 per accepted outcome
  it('computes exact unit economics, returns null for zero accepted outcomes, and returns null for 100%-unpriced usage', async() => {
    const pricedStore = makeFakeCostStore({
      llmRows: [
        {
          id: '1', threadId: 'parent-thread', responseProvider: 'anthropic', requestProvider: null,
          model: 'claude-sonnet-4', eventAt: '2026-12-16T17:10:00.000Z',
          promptTokens: 1_000_000, completionTokens: 0, tokensUsed: 1_000_000, // exactly $3.00
        },
      ],
    });
    const service = new SessionCostService(pricedStore);

    const twoAccepted: NormalizedOutcomeInventory = {
      sourceKind:          'json_inline',
      sourceRef:           null,
      sourceHash:          'a'.repeat(64),
      items:               [
        { id: 'T1', status: 'accepted' },
        { id: 'T2', status: 'accepted' },
        { id: 'T3', status: 'not_accepted' },
      ],
      acceptedCount:       2,
      notAcceptedCount:    1,
      totalCount:          3,
      duplicatesCollapsed: 0,
    };

    const pricedReport = await service.readCost(makeBoundary({ outcomeInventory: twoAccepted }));
    expect(pricedReport.unitEconomics).toMatchObject({
      acceptedCount:      2,
      notAcceptedCount:   1,
      totalCount:         3,
      costPerAcceptedUsd: 1.5,
      costPerOutcomeUsd:  1.0,
      tokensPerAccepted:  500_000,
    });

    const zeroAccepted: NormalizedOutcomeInventory = {
      ...twoAccepted,
      items:            [{ id: 'T1', status: 'not_accepted' }],
      acceptedCount:    0,
      notAcceptedCount: 1,
      totalCount:       1,
    };
    const zeroAcceptedReport = await service.readCost(makeBoundary({ outcomeInventory: zeroAccepted }));
    expect(zeroAcceptedReport.unitEconomics).toMatchObject({
      acceptedCount:      0,
      costPerAcceptedUsd: null,
      tokensPerAccepted:  null,
      costPerOutcomeUsd:  3.0,
    });

    // 100%-unpriced usage must return null (NOT $0.00) for costPerAcceptedUsd and costPerOutcomeUsd (PR #4091)
    const unpricedStore = makeFakeCostStore({
      llmRows: [
        {
          id: '2', threadId: 'parent-thread', responseProvider: 'custom', requestProvider: null,
          model: 'mystery-model-x99', eventAt: '2026-12-16T17:10:00.000Z',
          promptTokens: 50_000, completionTokens: 10_000, tokensUsed: 60_000,
        },
      ],
    });
    const unpricedReport = await new SessionCostService(unpricedStore).readCost(makeBoundary({ outcomeInventory: twoAccepted }));
    expect(unpricedReport.totalCostUsd).toBe(0);
    expect(unpricedReport.pricingCoverage).toMatchObject({
      pricedTokens:      0,
      unpricedTokens:    60_000,
      pricedCoveragePct: 0,
      unpricedModels:    ['mystery-model-x99'],
    });
    expect(unpricedReport.unitEconomics).toMatchObject({
      acceptedCount:      2,
      costPerAcceptedUsd: null,
      costPerOutcomeUsd:  null,
      tokensPerAccepted:  30_000,
    });
  });

  // Story: Rare Claude result rows with missing/generic models fall back to targeted preceding assistant model lookup
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T8)
  // Catches: Claude CLI turns appearing as unpriced/(unknown model) when only the assistant message recorded the real model
  it('resolves unresolved Claude result model via targeted preceding assistant lookup', async() => {
    const store = makeFakeCostStore({
      cliRows: [
        {
          id: '501', threadId: 'child-claude', provider: 'claude-code', model: 'default',
          eventAt: '2026-12-16T17:10:00.000Z', cliSessionId: 's1',
          cliEventType: 'result', cliEventSubtype: 'success',
          eventModel: '<synthetic>',
          eventUsage: { input_tokens: 100_000, output_tokens: 10_000 },
          modelUsageKeys: ['<synthetic>', 'claude-code'],
        },
      ],
      assistantRows: [
        { resultId: '501', assistantModel: 'claude-opus-4-6' },
      ],
    });

    const report = await new SessionCostService(store).readCost(makeBoundary());
    expect(report.pricedCalls).toBe(1);
    expect(report.unpricedCalls).toBe(0);
    expect(report.byModel[0]).toMatchObject({ model: 'claude-opus-4-6', pricingRuleId: 'claude-opus' });
  });
});

describe('PricingCatalog, ClaudeCodeService & models/usage (T8 & T12)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T18:00:00.000Z'));
    settingsStore.clear();
    meterableStore.length = 0;
  });

  const openDatabases: PGlite[] = [];
  afterEach(async() => { vi.useRealTimers(); await Promise.all(openDatabases.splice(0).map(db => db.close())) });

  // Story: PricingCatalog prices current Sulla models (haiku, gpt-6*, gemini-4-neon) and flags generic placeholders or unknown models as explicitly unpriced
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T8)
  // Catches: new Sulla models silently pricing as $0 or unknown models treated as priced
  it('prices bare haiku, gpt-6*, gemini-4-neon and marks placeholders/unknown models as unpriced with deterministic snapshot replay', () => {
    const catalog = new PricingCatalog();

    expect(catalog.resolvePricing('haiku')).toMatchObject({ priced: true, pricingRuleId: 'claude-haiku', pricingTier: 'published_list' });
    expect(catalog.resolvePricing('gpt-6-astra')).toMatchObject({ priced: true, pricingRuleId: 'gpt-6-astra', pricingTier: 'family_equivalent' });
    expect(catalog.resolvePricing('gpt-6-sol')).toMatchObject({ priced: true, pricingRuleId: 'gpt-6-sol', pricingTier: 'family_equivalent' });
    expect(catalog.resolvePricing('gpt-6-luna')).toMatchObject({ priced: true, pricingRuleId: 'gpt-6-luna', pricingTier: 'family_equivalent' });
    expect(catalog.resolvePricing('gemini-4-neon')).toMatchObject({ priced: true, pricingRuleId: 'gemini-4-neon', pricingTier: 'family_equivalent' });
    expect(catalog.resolvePricing('gemini-pro-orchestrator-neon')).toMatchObject({ priced: true, pricingRuleId: 'gemini-pro-orchestrator-neon' });

    for (const unpriced of ['', 'default', 'claude-code', 'codex', 'antigravity', '<synthetic>', '(unknown model)', 'acme-unknown-v9']) {
      expect(catalog.resolvePricing(unpriced)).toMatchObject({ priced: false, pricingTier: 'unpriced', rates: null });
    }

    const replayed = PricingCatalog.fromSnapshot(catalog.snapshot());
    expect(replayed.version).toBe(catalog.version);
    expect(replayed.hash).toBe(catalog.hash);
    expect(replayed.resolvePricing('gemini-4-neon')).toEqual(catalog.resolvePricing('gemini-4-neon'));
  });

  // Story: Claude Code CLI model resolution ignores generic placeholders like default/claude-code/<synthetic> and preserves real reported models
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T8)
  // Catches: Claude Code usage records being logged as "(unknown model)" or "default" when real model names were reported
  it('resolves real Claude Code model names over generic placeholders in ClaudeCodeService', () => {
    const service = new ClaudeCodeService() as unknown as {
      resolveResultModel: (parsed: unknown, reportedModel?: string, initModel?: string) => string | undefined;
    };

    expect(service.resolveResultModel({
      model:      'default',
      modelUsage: {
        '<synthetic>':        { inputTokens: 10 },
        'claude-code':        { inputTokens: 20 },
        'claude-sonnet-4-6':  { inputTokens: 5_000, outputTokens: 1_000 },
      },
    }, 'claude-code', 'default')).toBe('claude-sonnet-4-6');

    expect(service.resolveResultModel({ model: '<synthetic>' }, 'claude-opus-4-6', 'haiku')).toBe('claude-opus-4-6');
    expect(service.resolveResultModel({ model: 'default' }, 'default', 'haiku')).toBe('haiku');
    expect(service.resolveResultModel({ model: 'default' }, 'claude-code', '<synthetic>')).toBeUndefined();
  });

  // Story: models/usage preserves Codex cache clamp and surfaces pricing coverage & unpriced models while keeping existing filters working
  // Asked: 2026-12-16 · Source: TELEMETRY-SUMMARY-COST-BRIEF.md / ACCEPTANCE-telemetry-summary-cost.md (T8, T12)
  // Catches: broken models/usage response shape, Codex cached_input_tokens exceeding input_tokens, or silent $0 for unknown models
  it('exposes pricing coverage in models/usage and preserves Codex cache clamping', async() => {
    // Usage lives in the provider_usage_records ledger now (same columns and dedupe key as migration 0220).
    const db = new PGlite();
    openDatabases.push(db);
    await db.exec(`CREATE TABLE provider_usage_records (
      id BIGSERIAL PRIMARY KEY, ts TIMESTAMPTZ NOT NULL, provider_id TEXT NOT NULL, model TEXT,
      uncached_input_tokens BIGINT NOT NULL DEFAULT 0, cache_read_tokens BIGINT NOT NULL DEFAULT 0,
      cache_write_tokens BIGINT NOT NULL DEFAULT 0, output_tokens BIGINT NOT NULL DEFAULT 0, cost_usd NUMERIC,
      agent_id TEXT, job_id TEXT, task_index INTEGER, thread_id TEXT, cli_session_id TEXT, transcript_message_id TEXT,
      source TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE)`);
    const connection = { select: async(sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows } as never;
    const ledger = new ProviderUsageRecordRepository(connection);
    const base = { cacheWriteTokens: 0, costUsd: null, agentId: null, jobId: null, taskIndex: null, threadId: null, cliSessionId: null, transcriptMessageId: null, source: 'live' as const };
    await ledger.insert({ ...base, ts: new Date('2026-12-16T17:00:00.000Z'), providerId: 'claude-code', model: 'haiku', uncachedInputTokens: 100_000, cacheReadTokens: 0, outputTokens: 20_000, dedupeKey: 'claude:s:1' });
    // Live writes store the priced cost per row (ProviderUsageRowFactory); the aggregator sums cost_usd.
    // Codex cached input is a separate column: uncached 0, cache read 50k, output 10k (never negative fresh input).
    await ledger.insert({ ...base, ts: new Date('2026-12-16T17:10:00.000Z'), providerId: 'codex', model: 'gpt-6-sol', costUsd: 0.25, uncachedInputTokens: 0, cacheReadTokens: 50_000, outputTokens: 10_000, dedupeKey: 'codex:s:1:1' });
    await ledger.insert({ ...base, ts: new Date('2026-12-16T17:20:00.000Z'), providerId: 'antigravity', model: 'gemini-4-neon', uncachedInputTokens: 80_000, cacheReadTokens: 0, outputTokens: 20_000, dedupeKey: 'ag:s:1' });
    const codec = new UsageRecordCodec(() => new Date());
    const meterable = new MeterableUsageNormalizer(codec);
    const builder = new UsageSummaryBuilder(new ProviderUsageRepository(connection), ledger, new UsageSourceNormalizerRegistry([meterable]), meterable,
      new UsageAggregator(new PricingCatalog(codec), codec, () => new Date(), new UsageTokenSplit(codec)), codec, USAGE_PROVIDER_REGISTRY, () => new Date());
    usageSummary.build = (hours, profileId, provider) => builder.build(hours, profileId, provider);
    meterableStore.push(
      {
        created_at: '2026-12-16T17:25:00.000Z',
        quantity:   25_000,
        source:     'model:custom',
        metadata:   { provider: 'custom', model: 'mystery-local-llm', input_tokens: 20_000, output_tokens: 5_000 },
      },
    );

    const worker = new ModelsUsageWorker();
    const allRes = await (worker as any)._validatedCall({ hours: 24 });
    expect(allRes.successBoolean).toBe(true);
    const parsed = JSON.parse(allRes.responseString);

    expect(parsed.pricing.unpricedTokens).toBe(25_000);
    expect(parsed.pricing.pricedTokens).toBe(280_000);
    expect(parsed.pricing.unpricedModels).toEqual([
      { providerId: 'custom', model: 'mystery-local-llm', totalTokens: 25_000, requestCount: 1 },
    ]);

    const codexRow = parsed.models.find((m: any) => m.providerId === 'codex');
    expect(codexRow.cacheReadTokens).toBe(50_000);
    expect(codexRow.estimatedCostUsd).toBeGreaterThan(0);

    // Filter by model scopes pricing coverage cleanly
    const filteredRes = await (worker as any)._validatedCall({ hours: 24, model: 'mystery-local-llm' });
    const filteredParsed = JSON.parse(filteredRes.responseString);
    expect(filteredParsed.models).toHaveLength(1);
    expect(filteredParsed.pricing.pricedTokens).toBe(0);
    expect(filteredParsed.pricing.unpricedTokens).toBe(25_000);
    expect(filteredParsed.pricing.pricingCoverageRatio).toBe(0);

    // Codex cache clamp: cached input larger than input is clamped to input (cache-inclusive provider)
    const split = new UsageTokenSplit(new UsageRecordCodec()).split('codex', {
      ts:                  '2026-12-16T17:10:00.000Z',
      model:               'gpt-6-sol',
      input_tokens:        50_000,
      cached_input_tokens: 90_000,
      output_tokens:       10_000,
      total_tokens:        60_000,
    } as any);
    expect(split.cacheReadTokens).toBe(50_000);
    expect(split.uncachedInputTokens).toBe(0);
  });
});
