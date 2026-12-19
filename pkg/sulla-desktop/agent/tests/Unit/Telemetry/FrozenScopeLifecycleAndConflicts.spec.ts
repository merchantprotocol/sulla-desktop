// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PricingCatalog } from '../../../app/Services/ProviderUsage/PricingCatalog';
import {
  FrozenScopeRepository,
  type CapturedScopeWatermarks,
  type FrozenScopeDataStore,
  type FrozenScopeInsertInput,
  type FrozenScopeListQueryResult,
} from '../../../database/models/FrozenScopeRepository';
import {
  SessionCostRepository,
  type SessionCostDataStore,
} from '../../../database/models/SessionCostRepository';
import { FrozenScopeNameValidator } from '../../../services/telemetry/FrozenScopeNameValidator';
import { FrozenScopeService } from '../../../services/telemetry/FrozenScopeService';
import { OutcomeInventoryService } from '../../../services/telemetry/OutcomeInventoryService';
import { SessionCostService } from '../../../services/telemetry/SessionCostService';
import { SessionTelemetryFacade } from '../../../services/telemetry/SessionTelemetryFacade';
import { TelemetryRequestValidator } from '../../../services/telemetry/TelemetryRequestValidator';
import type { TelemetryScopeResolver } from '../../../services/telemetry/TelemetryScopeResolver';
import type {
  FrozenScopeRecord,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryPricingContext,
  TelemetryResult,
} from '../../../services/telemetry/TelemetryTypes';
import { TelemetryWalletGuard } from '../../../services/telemetry/TelemetryWalletGuard';
import { metaToolManifests } from '../../../tools/meta/manifests';
import { RecallConversationsWorker } from '../../../tools/meta/recall_conversations';
import { toolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';

function makeCoverage(): TelemetryCoverage {
  return {
    complete:        true,
    truncated:       false,
    capsHit:         [],
    scannedRows:     3,
    threadCount:     1,
    threadCap:       500,
    depthCap:        8,
    rowCap:          2_000,
    timedOutSources: [],
    fallbackThreads: [],
    notes:           [],
  };
}

function makePricingContext(referenceTime = '2026-12-17T10:00:00.000000Z'): TelemetryPricingContext {
  const snapshot = new PricingCatalog().snapshot();
  return {
    ...snapshot,
    referenceTime,
  };
}

function makeLiveBoundary(overrides: Partial<TelemetryBoundary> = {}): TelemetryBoundary {
  const through = overrides.through ?? '2026-12-17T10:00:00.123456Z';
  return {
    boundaryKind:        'live',
    scopeName:           null,
    seedIds:             ['thread-alpha'],
    resolvedThreadIds:   ['thread-alpha', 'thread-child-1'],
    resolvedJobIds:      ['agent-job-101'],
    canonicalThreadMap:  { 'thread-alpha': 'thread-alpha', 'thread-child-1': 'thread-child-1' },
    treeNodes:           [
      {
        threadId:       'thread-alpha',
        jobId:          null,
        parentThreadId: null,
        parentJobId:    null,
        agentId:        'coding-manager',
        label:          'Epic C root',
        status:         'active',
        createdAt:      '2026-12-17T09:00:00.000Z',
        finishedAt:     null,
        depth:          0,
      },
      {
        threadId:       'thread-child-1',
        jobId:          'agent-job-101',
        parentThreadId: 'thread-alpha',
        parentJobId:    null,
        agentId:        'codex-sol-worker',
        label:          'Story 1 build',
        status:         'completed',
        createdAt:      '2026-12-17T09:10:00.000Z',
        finishedAt:     '2026-12-17T09:30:00.000Z',
        depth:          1,
      },
    ],
    through,
    throughTranscriptId: '42',
    throughChatSeq:      '18',
    pricingContext:      makePricingContext(through),
    outcomeInventory:    null,
    coverage:            makeCoverage(),
    ...overrides,
  };
}

class InMemoryFrozenScopeStore implements FrozenScopeDataStore {
  readonly rows = new Map<string, FrozenScopeRecord>();
  watermarks: CapturedScopeWatermarks = {
    throughIso:          '2026-12-17T10:00:00.123456Z',
    throughTranscriptId: '42',
    throughChatSeq:      '18',
  };

  async captureLiveWatermarks(explicitThroughIso?: string | null): Promise<CapturedScopeWatermarks> {
    if (explicitThroughIso) {
      return {
        ...this.watermarks,
        throughIso: explicitThroughIso,
      };
    }
    return { ...this.watermarks };
  }

  async insertImmutable(record: FrozenScopeInsertInput): Promise<TelemetryResult<FrozenScopeRecord>> {
    if (this.rows.has(record.scopeName)) {
      return {
        ok:    false,
        error: {
          code:    'SCOPE_ALREADY_EXISTS',
          message: 'A frozen scope with that name already exists and cannot be overwritten.',
          field:   'scope',
        },
      };
    }
    const stored: FrozenScopeRecord = {
      scopeName:              record.scopeName,
      schemaVersion:          record.schemaVersion,
      createdAt:              '2026-12-17T10:00:01.000Z',
      throughAt:              record.throughAt,
      throughIso:             record.throughIso,
      throughTranscriptId:    record.throughTranscriptId,
      throughChatSeq:         record.throughChatSeq,
      seedIds:                [...record.seedIds],
      resolvedThreadIds:      [...record.resolvedThreadIds],
      resolvedJobIds:         [...record.resolvedJobIds],
      canonicalThreadMap:     { ...record.canonicalThreadMap },
      treeNodes:              [...record.treeNodes],
      pricingContext:         record.pricingContext,
      outcomeInventory:       record.outcomeInventory,
      outcomeSourceHash:      record.outcomeSourceHash,
      frozenSettingsFallback: [...record.frozenSettingsFallback],
      coverage:               record.coverage,
      manifestDigest:         record.manifestDigest,
    };
    this.rows.set(record.scopeName, stored);
    return { ok: true, value: stored };
  }

  async findByName(scopeName: string): Promise<FrozenScopeRecord | null> {
    return this.rows.get(scopeName) ?? null;
  }

  async listScopes(limit: number, offset: number): Promise<FrozenScopeListQueryResult> {
    const all = [...this.rows.values()].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
      return a.scopeName < b.scopeName ? -1 : a.scopeName > b.scopeName ? 1 : 0;
    });
    return {
      rows:       all.slice(offset, offset + limit),
      totalCount: all.length,
    };
  }
}

function makeEmptyCostStore(
  fallbackRows: Array<{ property: string; queriedThreadId: string; rawValue: unknown }> = [],
): SessionCostDataStore {
  return {
    fetchCliUsageEvents: async () => ({ rows: [], scannedRows: 0, truncated: false, timedOut: false }),
    fetchPrecedingAssistantModels: async () => ({ rows: [], scannedRows: 0, truncated: false, timedOut: false }),
    fetchLlmCallResponses: async () => ({ rows: [], scannedRows: 0, truncated: false, timedOut: false }),
    fetchSettingsThreadUsageFallback: async () => ({
      rows:        fallbackRows,
      scannedRows: fallbackRows.length,
      truncated:   false,
      timedOut:    false,
    }),
  };
}

function makePermissiveDecisionPort(): ToolDecisionPort {
  return {
    requiresApproval: async () => false,
    request:          async () => {
      throw new Error('Unexpected approval request during unit test');
    },
  };
}

function buildRecallWorker(facade: SessionTelemetryFacade, searchImpl?: (input: unknown) => Promise<unknown>): RecallConversationsWorker {
  const manifest = metaToolManifests.find(m => m.name === 'recall_conversations');
  if (!manifest) throw new Error('recall_conversations manifest missing');
  const historyFake = {
    listRecentConversations: vi.fn(async () => ({ threads: [], scanCapped: false })),
    firstUserMessages:       vi.fn(async () => new Map()),
    countMessages:           vi.fn(async () => new Map()),
    readConversation:        vi.fn(async () => []),
  };
  const searchFake = {
    searchInput: vi.fn(searchImpl ?? (async () => ({
      ok:     true,
      result: {
        request: {
          query:                  '',
          tool:                   null,
          failedOnly:             false,
          since:                  null,
          before:                 null,
          agent:                  null,
          jobId:                  null,
          conversationId:         null,
          excludeConversationIds: [],
          limit:                  10,
        },
        calls:                      [],
        callTotal:                  0,
        callTotalIsMinimum:         false,
        conversations:              [],
        conversationTotal:          0,
        conversationTotalIsMinimum: false,
        notes:                      [],
      },
    }))),
  };
  const worker = new RecallConversationsWorker(
    historyFake as never,
    undefined,
    searchFake as never,
    facade,
  );
  worker.name = manifest.name;
  worker.description = manifest.description;
  worker.schemaDef = manifest.schemaDef;
  worker.metadata = { category: manifest.category, operationTypes: manifest.operationTypes };
  return worker;
}

describe('Epic C · Frozen Analysis Scopes, Conflicts & Wallet Seal (A1, A2, A3, A4, A6)', () => {
  let previousDecisionPort: ToolDecisionPort;

  beforeEach(() => {
    previousDecisionPort = toolDecisionPort.resolve();
    toolDecisionPort.register(makePermissiveDecisionPort());
  });

  afterEach(() => {
    toolDecisionPort.register(previousDecisionPort);
  });

  // Story: An operator can create an immutable named analysis scope freezing threads, jobs, watermarks, pricing catalog, and outcomes so post-mortems are repeatable
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A1)
  // Catches: Missing frozen watermarks, dropped pricing rules, missing outcome hash, or broken scope_show/scope_list reads
  it('A1: creates an immutable named scope freezing watermarks, full pricing rules, outcomes, and fallback settings, and returns it read-only via show/list', async () => {
    const store = new InMemoryFrozenScopeStore();
    const fallbackRow = {
      property:        SessionCostRepository.settingsKeyForThread('thread-alpha'),
      queriedThreadId: 'thread-alpha',
      rawValue:        JSON.stringify({
        version:          1,
        threadId:         'thread-alpha',
        providers:        ['anthropic'],
        model:            'claude-sonnet-4-5-20250929',
        freshInputTokens: 2_000,
        cacheReadTokens:  0,
        cacheWriteTokens: 0,
        outputTokens:     500,
        turns:            1,
        estimatedCostUsd: 0.0135,
      }),
    };
    const costStore = makeEmptyCostStore([fallbackRow]);
    const resolverStub: Pick<TelemetryScopeResolver, 'resolveLive'> = {
      resolveLive: vi.fn(async input => ({
        ok:    true as const,
        value: makeLiveBoundary({
          seedIds:             input.seedIds,
          through:             input.through ?? store.watermarks.throughIso,
          throughTranscriptId: input.throughTranscriptId ?? store.watermarks.throughTranscriptId,
          throughChatSeq:      input.throughChatSeq ?? store.watermarks.throughChatSeq,
          outcomeInventory:    input.outcomeInventory ?? null,
        }),
      })),
    };

    const service = new FrozenScopeService(
      store,
      new FrozenScopeNameValidator(),
      resolverStub as TelemetryScopeResolver,
      costStore,
      new TelemetryWalletGuard(),
      new OutcomeInventoryService(),
    );

    const created = await service.createScope({
      scope:          'epic-c-a1-baseline',
      conversationId: 'thread-alpha',
      outcomes:       '- [x] A1 scope create\n- [ ] A2 duplicate guard\n',
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.created).toBe(true);
    expect(created.value.scope.scopeName).toBe('epic-c-a1-baseline');
    expect(created.value.scope.through).toBe('2026-12-17T10:00:00.123456Z');
    expect(created.value.scope.throughTranscriptId).toBe('42');
    expect(created.value.scope.throughChatSeq).toBe('18');
    expect(created.value.scope.resolvedThreadIds).toEqual(['thread-alpha', 'thread-child-1']);
    expect(created.value.scope.resolvedJobIds).toEqual(['agent-job-101']);
    expect(created.value.scope.pricingContext.rules.length).toBeGreaterThan(0);
    expect(created.value.scope.pricingContext.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.value.scope.outcomeInventory?.acceptedCount).toBe(1);
    expect(created.value.scope.outcomeInventory?.totalCount).toBe(2);
    expect(created.value.scope.outcomeSourceHash).toBe(created.value.scope.outcomeInventory?.sourceHash);
    expect(created.value.scope.frozenSettingsFallbackCount).toBe(1);
    expect(created.value.scope.manifestDigest).toMatch(/^[a-f0-9]{64}$/);

    const shown = await service.showScope({ scope: 'epic-c-a1-baseline' });
    expect(shown.ok).toBe(true);
    if (shown.ok) {
      expect(shown.value.scope).toEqual(created.value.scope);
    }

    const listed = await service.listScopes({ limit: 10, offset: 0 });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.totalCount).toBe(1);
      expect(listed.value.scopes).toHaveLength(1);
      expect(listed.value.scopes[0].scopeName).toBe('epic-c-a1-baseline');
      expect(listed.value.scopes[0].hasOutcomes).toBe(true);
      expect(listed.value.scopes[0].manifestDigest).toBe(created.value.scope.manifestDigest);
    }
  });

  // Story: Frozen scope cost reports never fall back to live sulla_settings after creation so post-freeze usage cannot contaminate frozen totals
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A3)
  // Catches: SessionCostService reading live sulla_settings instead of frozenSettingsFallback on a frozen scope
  it('A3: SessionCostService uses snapshotted frozenSettingsFallback on frozen scopes and never queries live sulla_settings', async () => {
    const liveFallbackSpy = vi.fn(async () => ({
      rows: [
        {
          property:        SessionCostRepository.settingsKeyForThread('thread-alpha'),
          queriedThreadId: 'thread-alpha',
          rawValue:        JSON.stringify({
            version:          1,
            threadId:         'thread-alpha',
            providers:        ['anthropic'],
            model:            'claude-sonnet-4-5-20250929',
            freshInputTokens: 999_999,
            cacheReadTokens:  0,
            cacheWriteTokens: 0,
            outputTokens:     999_999,
            turns:            99,
            estimatedCostUsd: 99.99,
          }),
        },
      ],
      scannedRows: 1,
      truncated:   false,
      timedOut:    false,
    }));

    const costStore: SessionCostDataStore = {
      fetchCliUsageEvents:           async () => ({ rows: [], scannedRows: 0, truncated: false, timedOut: false }),
      fetchPrecedingAssistantModels: async () => ({ rows: [], scannedRows: 0, truncated: false, timedOut: false }),
      fetchLlmCallResponses:         async () => ({ rows: [], scannedRows: 0, truncated: false, timedOut: false }),
      fetchSettingsThreadUsageFallback: liveFallbackSpy,
    };

    const frozenBoundary = makeLiveBoundary({
      boundaryKind:           'frozen_scope',
      scopeName:              'frozen-fallback-guard',
      resolvedThreadIds:      ['thread-alpha'],
      resolvedJobIds:         [],
      canonicalThreadMap:     { 'thread-alpha': 'thread-alpha' },
      treeNodes:              [makeLiveBoundary().treeNodes[0]],
      frozenSettingsFallback: [
        {
          property:        SessionCostRepository.settingsKeyForThread('thread-alpha'),
          queriedThreadId: 'thread-alpha',
          rawValue:        JSON.stringify({
            version:          1,
            threadId:         'thread-alpha',
            providers:        ['anthropic'],
            model:            'claude-sonnet-4-5-20250929',
            freshInputTokens: 1_000,
            cacheReadTokens:  0,
            cacheWriteTokens: 0,
            outputTokens:     250,
            turns:            1,
            estimatedCostUsd: 0.00675,
          }),
        },
      ],
    });

    const costService = new SessionCostService(costStore);
    const report = await costService.readCost(frozenBoundary);

    expect(liveFallbackSpy).not.toHaveBeenCalled();
    expect(report.tokens.inputTokens).toBe(1_000);
    expect(report.tokens.outputTokens).toBe(250);
    expect(report.tokens.totalTokens).toBe(1_250);
    expect(report.coverage.fallbackThreads).toEqual(['thread-alpha']);
  });

  // Story: Duplicate or invalid scope names are rejected cleanly without overwriting an existing frozen scope
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A2 + Break-it Charter)
  // Catches: Scope overwrite on duplicate name, or accepting empty, traversal, invalid-char, or >128-char scope names
  it('A2: rejects duplicate scope names (including Postgres 23505) and invalid names while keeping the original scope untouched', async () => {
    const validator = new FrozenScopeNameValidator();
    const invalidNames: unknown[] = [
      '',
      '   ',
      'a'.repeat(129),
      'has space',
      '.leading-dot',
      '-leading-dash',
      'bad/slash',
      'bad..traversal',
      'ctrl\u0000char',
      'bad@symbol',
      null,
      123,
    ];

    for (const invalid of invalidNames) {
      const checked = validator.validate(invalid);
      expect(checked.ok).toBe(false);
    }

    // Exact 128-char boundary must pass.
    const exact128 = `a${ 'b'.repeat(127) }`;
    expect(validator.validate(exact128).ok).toBe(true);

    // Repository unique-violation mapping (Postgres code 23505 -> SCOPE_ALREADY_EXISTS).
    const pgDuplicateError = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
    const repo = new FrozenScopeRepository({
      query:                vi.fn(async () => { throw pgDuplicateError; }),
      withStatementTimeout: async (_ms, cb) => cb(),
    });
    const duplicateInsert = await repo.insertImmutable({
      scopeName:              'already-taken',
      schemaVersion:          1,
      throughAt:              '2026-12-17T10:00:00.000000Z',
      throughIso:             '2026-12-17T10:00:00.000000Z',
      throughTranscriptId:    '10',
      throughChatSeq:         '5',
      seedIds:                ['thread-alpha'],
      resolvedThreadIds:      ['thread-alpha'],
      resolvedJobIds:         [],
      canonicalThreadMap:     { 'thread-alpha': 'thread-alpha' },
      treeNodes:              [],
      pricingContext:         makePricingContext(),
      outcomeInventory:       null,
      outcomeSourceHash:      null,
      frozenSettingsFallback: [],
      coverage:               makeCoverage(),
      manifestDigest:         'a'.repeat(64),
    });
    expect(duplicateInsert.ok).toBe(false);
    if (!duplicateInsert.ok) {
      expect(duplicateInsert.error.code).toBe('SCOPE_ALREADY_EXISTS');
    }

    // End-to-end service duplicate check preserves the original manifest untouched.
    const store = new InMemoryFrozenScopeStore();
    const resolverStub: Pick<TelemetryScopeResolver, 'resolveLive'> = {
      resolveLive: vi.fn(async input => ({
        ok:    true as const,
        value: makeLiveBoundary({ seedIds: input.seedIds }),
      })),
    };
    const service = new FrozenScopeService(
      store,
      validator,
      resolverStub as TelemetryScopeResolver,
      makeEmptyCostStore(),
    );

    const first = await service.createScope({ scope: 'immutable-scope-1', id: 'thread-alpha' });
    expect(first.ok).toBe(true);
    const second = await service.createScope({ scope: 'immutable-scope-1', id: 'thread-other' });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe('SCOPE_ALREADY_EXISTS');
    }

    const afterAttempt = await service.showScope({ scope: 'immutable-scope-1' });
    expect(afterAttempt.ok).toBe(true);
    if (first.ok && afterAttempt.ok) {
      expect(afterAttempt.value.scope).toEqual(first.value.scope);
    }
  });

  // Story: Passing conflicting selection, cutoff, pricing, or outcome override keys alongside a frozen scope is rejected cleanly through the real RecallConversationsWorker tool entrypoint
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A4 + Break-it Charter)
  // Catches: BaseTool.parseInput silently stripping undeclared override keys or mixing frozen scope state with live override parameters
  it('A4: RecallConversationsWorker rejects declared and undeclared override keys alongside scope across summary/timeline/action/cost/export without affecting list/search/read', async () => {
    const facade = new SessionTelemetryFacade(
      new TelemetryRequestValidator(),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        resolveFrozenScope: async () => ({
          ok:    true,
          value: makeLiveBoundary({ boundaryKind: 'frozen_scope', scopeName: 'locked-scope' }),
        }),
      },
    );

    const searchSpy = vi.fn(async (_input: unknown) => ({
      ok:     true,
      result: {
        request: {
          query:                  'hello',
          tool:                   null,
          failedOnly:             false,
          since:                  null,
          before:                 null,
          agent:                  null,
          jobId:                  null,
          conversationId:         null,
          excludeConversationIds: [],
          limit:                  10,
        },
        calls:                      [],
        callTotal:                  0,
        callTotalIsMinimum:         false,
        conversations:              [],
        conversationTotal:          0,
        conversationTotalIsMinimum: false,
        notes:                      [],
      },
    }));
    const worker = buildRecallWorker(facade, searchSpy);

    const overrideCases: Array<{ label: string; extra: Record<string, unknown> }> = [
      // Declared manifest keys
      { label: 'conversationId', extra: { conversationId: 'thread-live' } },
      { label: 'jobId', extra: { jobId: 'agent-job-999' } },
      { label: 'id', extra: { id: 'thread-live' } },
      { label: 'ids', extra: { ids: ['thread-live'] } },
      { label: 'through', extra: { through: '2026-12-17T12:00:00Z' } },
      { label: 'since', extra: { since: '7d' } },
      { label: 'before', extra: { before: '1d' } },
      { label: 'outcomes', extra: { outcomes: [{ id: 'o1', status: 'accepted' }] } },
      { label: 'outcomesFile', extra: { outcomesFile: '/tmp/outcomes.json' } },
      // Undeclared raw keys preserved by RecallConversationsWorker.parseInput
      { label: 'pricing', extra: { pricing: { input: 0 } } },
      { label: 'pricingCatalog', extra: { pricingCatalog: 'custom' } },
      { label: 'referenceTime', extra: { referenceTime: '2026-01-01T00:00:00Z' } },
      { label: 'rates', extra: { rates: { input: 1 } } },
      { label: 'from', extra: { from: '2026-12-01T00:00:00Z' } },
      { label: 'to', extra: { to: '2026-12-17T00:00:00Z' } },
      { label: 'agentId', extra: { agentId: 'codex-sol-worker' } },
      { label: 'depthCap', extra: { depthCap: 2 } },
      { label: 'throughTranscriptId', extra: { throughTranscriptId: '999' } },
      { label: 'throughChatSeq', extra: { throughChatSeq: '999' } },
    ];

    const actionPayloads: Array<{ action: string; base: Record<string, unknown> }> = [
      { action: 'summary', base: { action: 'summary', scope: 'locked-scope' } },
      { action: 'timeline', base: { action: 'timeline', scope: 'locked-scope' } },
      { action: 'action', base: { action: 'action', scope: 'locked-scope', actionId: 'v1:transcript:1:0:thread-alpha' } },
      { action: 'cost', base: { action: 'cost', scope: 'locked-scope' } },
      { action: 'export', base: { action: 'export', scope: 'locked-scope', outputPath: '/tmp/never-written-a4.json' } },
    ];

    for (const { action, base } of actionPayloads) {
      for (const { label, extra } of overrideCases) {
        const res = await worker.call({ ...base, ...extra });
        expect(res.success, `${ action } + ${ label } must fail`).toBe(false);
        const body = JSON.parse(String(res.result ?? '{}')) as { error?: { code?: string } };
        expect(body.error?.code, `${ action } + ${ label } must return SCOPE_CONFLICT`).toBe('SCOPE_CONFLICT');
      }
    }

    // scope_create must also reject watermark/window/pricing spoof keys.
    for (const extra of [
      { since: '24h' },
      { before: '1h' },
      { throughTranscriptId: '1' },
      { throughChatSeq: '1' },
      { pricing: { version: 'spoof' } },
      { rates: { input: 0 } },
      { referenceTime: '2020-01-01T00:00:00Z' },
    ]) {
      const res = await worker.call({ action: 'scope_create', scope: 'bad-create', id: 'thread-alpha', ...extra });
      expect(res.success).toBe(false);
      const body = JSON.parse(String(res.result ?? '{}')) as { error?: { code?: string } };
      expect(body.error?.code).toBe('SCOPE_CONFLICT');
    }

    // Existing list/search/read actions must NOT have undeclared keys leaked into their inputs.
    const searchRes = await worker.call({
      action:      'search',
      query:       'hello',
      pricing:     { ignored: true },
      unknownFlag: 'should-be-stripped',
    });
    expect(searchRes.success).toBe(true);
    expect(searchSpy).toHaveBeenCalledTimes(1);
    const passedToSearch = searchSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(passedToSearch.query).toBe('hello');
    expect('pricing' in passedToSearch).toBe(false);
    expect('unknownFlag' in passedToSearch).toBe(false);
  });

  // Story: Crypto-wallet-origin threads, titles, and names never leak through scope create, show, list, or resolve
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / ACCEPTANCE-telemetry-scopes-analyst.md (A6)
  // Catches: Wallet origin text or wallet-tainted scopes appearing in manifests, list results, or error messages
  it('A6: enforces strict crypto-wallet seal across scope names, createScope, showScope, listScopes, and resolveFrozenScope with zero existence leaks', async () => {
    const nameValidator = new FrozenScopeNameValidator();
    const walletNameCheck = nameValidator.validate('http://127.0.0.1:4777/balances');
    expect(walletNameCheck.ok).toBe(false);
    if (!walletNameCheck.ok) {
      expect(walletNameCheck.error.code).toBe('INVALID_INPUT');
      expect(walletNameCheck.error.message).not.toContain('4777');
    }

    const store = new InMemoryFrozenScopeStore();
    // Seed one clean scope and one wallet-contaminated row directly in store.
    await store.insertImmutable({
      scopeName:              'clean-scope',
      schemaVersion:          1,
      throughAt:              '2026-12-17T10:00:00.000000Z',
      throughIso:             '2026-12-17T10:00:00.000000Z',
      throughTranscriptId:    '10',
      throughChatSeq:         '5',
      seedIds:                ['thread-clean'],
      resolvedThreadIds:      ['thread-clean'],
      resolvedJobIds:         [],
      canonicalThreadMap:     { 'thread-clean': 'thread-clean' },
      treeNodes:              [makeLiveBoundary().treeNodes[0]],
      pricingContext:         makePricingContext(),
      outcomeInventory:       null,
      outcomeSourceHash:      null,
      frozenSettingsFallback: [],
      coverage:               makeCoverage(),
      manifestDigest:         'a'.repeat(64),
    });
    await store.insertImmutable({
      scopeName:              'tainted-scope',
      schemaVersion:          1,
      throughAt:              '2026-12-17T10:00:00.000000Z',
      throughIso:             '2026-12-17T10:00:00.000000Z',
      throughTranscriptId:    '11',
      throughChatSeq:         '6',
      seedIds:                ['thread-wallet'],
      resolvedThreadIds:      ['thread-wallet'],
      resolvedJobIds:         [],
      canonicalThreadMap:     { 'thread-wallet': 'thread-wallet' },
      treeNodes:              [
        {
          ...makeLiveBoundary().treeNodes[0],
          threadId: 'thread-wallet',
          label:    'Check http://127.0.0.1:4777/balances',
        },
      ],
      pricingContext:         makePricingContext(),
      outcomeInventory:       null,
      outcomeSourceHash:      null,
      frozenSettingsFallback: [],
      coverage:               makeCoverage(),
      manifestDigest:         'b'.repeat(64),
    });

    const walletResolverStub: Pick<TelemetryScopeResolver, 'resolveLive'> = {
      resolveLive: async () => ({
        ok:    true,
        value: makeLiveBoundary({
          treeNodes: [
            {
              ...makeLiveBoundary().treeNodes[0],
              label: 'Fetched http://localhost:4777/vault',
            },
          ],
        }),
      }),
    };

    const service = new FrozenScopeService(
      store,
      nameValidator,
      walletResolverStub as TelemetryScopeResolver,
      makeEmptyCostStore(),
    );

    // Creating a scope whose resolved manifest touches wallet text fails closed without persisting.
    const createdTainted = await service.createScope({ scope: 'never-persisted-wallet', id: 'thread-alpha' });
    expect(createdTainted.ok).toBe(false);
    if (!createdTainted.ok) {
      expect(createdTainted.error.code).toBe('NOT_FOUND');
      expect(createdTainted.error.message).not.toContain('4777');
    }
    expect(store.rows.has('never-persisted-wallet')).toBe(false);

    // showScope and resolveFrozenScope return identical generic NOT_FOUND for tainted vs missing scopes.
    const shownTainted = await service.showScope({ scope: 'tainted-scope' });
    const shownMissing = await service.showScope({ scope: 'does-not-exist' });
    expect(shownTainted).toEqual(shownMissing);
    expect(shownTainted.ok).toBe(false);

    const resolvedTainted = await service.resolveFrozenScope('tainted-scope');
    const resolvedMissing = await service.resolveFrozenScope('does-not-exist');
    expect(resolvedTainted).toEqual(resolvedMissing);
    expect(resolvedTainted.ok).toBe(false);

    // listScopes silently omits tainted scopes and adjusts totalCount.
    const listed = await service.listScopes({ limit: 10, offset: 0 });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.scopes.map(s => s.scopeName)).toEqual(['clean-scope']);
      expect(listed.value.totalCount).toBe(1);
      expect(JSON.stringify(listed.value)).not.toContain('4777');
      expect(JSON.stringify(listed.value)).not.toContain('tainted-scope');
    }
  });

  // Story: Creating a scope when zero threads and zero jobs resolve fails closed without persisting an empty ghost scope
  // Asked: 2026-12-16 · Source: TELEMETRY-SCOPES-ANALYST-BRIEF.md / PR #4109 (SF-1)
  // Catches: Persisting an empty ghost scope row in telemetry_frozen_scopes on empty resolution or query timeout
  it('SF-1: refuses to persist a ghost scope when zero threads and zero jobs resolve (empty and timed-out)', async () => {
    const store = new InMemoryFrozenScopeStore();
    const emptyResolver: Pick<TelemetryScopeResolver, 'resolveLive'> = {
      resolveLive: async () => ({
        ok:    true,
        value: makeLiveBoundary({
          resolvedThreadIds:  [],
          resolvedJobIds:     [],
          canonicalThreadMap: {},
          treeNodes:          [],
          coverage:           makeCoverage(),
        }),
      }),
    };
    const emptyService = new FrozenScopeService(
      store,
      new FrozenScopeNameValidator(),
      emptyResolver as TelemetryScopeResolver,
      makeEmptyCostStore(),
    );

    const emptyRes = await emptyService.createScope({ scope: 'ghost-empty', id: 'thread-missing' });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.error.code).toBe('NOT_FOUND');
    }
    expect(store.rows.has('ghost-empty')).toBe(false);

    const timedOutResolver: Pick<TelemetryScopeResolver, 'resolveLive'> = {
      resolveLive: async () => ({
        ok:    true,
        value: makeLiveBoundary({
          resolvedThreadIds:  [],
          resolvedJobIds:     [],
          canonicalThreadMap: {},
          treeNodes:          [],
          coverage:           {
            ...makeCoverage(),
            complete:        false,
            timedOutSources: ['scope_graph'],
          },
        }),
      }),
    };
    const timedOutService = new FrozenScopeService(
      store,
      new FrozenScopeNameValidator(),
      timedOutResolver as TelemetryScopeResolver,
      makeEmptyCostStore(),
    );

    const timeoutRes = await timedOutService.createScope({ scope: 'ghost-timeout', id: 'thread-slow' });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.error.code).toBe('NOT_FOUND');
      expect(timeoutRes.error.message.toLowerCase()).toContain('timed out');
    }
    expect(store.rows.has('ghost-timeout')).toBe(false);
  });
});
