// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import {
  FrozenScopeRepository,
  type FrozenScopeDataStore,
  type FrozenScopeInsertInput,
} from '../../database/models/FrozenScopeRepository';
import {
  SessionCostRepository,
  type SessionCostDataStore,
} from '../../database/models/SessionCostRepository';
import { FrozenScopeNameValidator } from './FrozenScopeNameValidator';
import { OutcomeInventoryService } from './OutcomeInventoryService';
import { SessionCostUsageExtractor } from './SessionCostUsageExtractor';
import type { FrozenScopeResolver } from './SessionTelemetryFacade';
import { TelemetryRequestValidator } from './TelemetryRequestValidator';
import { TelemetryScopeResolver } from './TelemetryScopeResolver';
import type {
  FrozenScopeManifest,
  FrozenScopeRecord,
  FrozenScopeSummaryItem,
  FrozenSettingsThreadUsageRow,
  NormalizedOutcomeInventory,
  ScopeCreateRequest,
  ScopeCreateResult,
  ScopeListResult,
  ScopeShowRequest,
  ScopeShowResult,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryResult,
  TelemetryValidationError,
} from './TelemetryTypes';
import { TelemetryWalletGuard, TelemetryWalletLeakError } from './TelemetryWalletGuard';

/**
 * Manages immutable named analysis scopes backed by `telemetry_frozen_scopes`.
 *
 * Implements `FrozenScopeResolver` for `SessionTelemetryFacade` and provides
 * `createScope`, `resolveFrozenScope`, `showScope`, and `listScopes` with:
 * - Atomic watermark capture (`through_iso`, `through_transcript_id`, `through_chat_seq`) before live resolution (MF-5)
 * - Full pricing catalog snapshot persistence (`version`, `hash`, `referenceTime`, `rules[]`)
 * - Un-transcripted `sulla_settings` fallback snapshotting at freeze time (GAP-A3-1)
 * - Strict immutability (`SCOPE_ALREADY_EXISTS` on duplicate names)
 * - Defense-in-depth crypto-wallet seal enforcement with zero existence leaks (A6)
 */
export class FrozenScopeService implements FrozenScopeResolver {
  static readonly SCHEMA_VERSION = 1;

  private static readonly NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'Named frozen scope was not found.',
    field:   'scope',
  });

  private static readonly GENERIC_SESSION_NOT_FOUND_ERROR: TelemetryValidationError = Object.freeze({
    code:    'NOT_FOUND',
    message: 'No matching session or job was found.',
    field:   null,
  });

  constructor(
    private readonly repository: FrozenScopeDataStore = new FrozenScopeRepository(),
    private readonly nameValidator: FrozenScopeNameValidator = new FrozenScopeNameValidator(),
    private readonly scopeResolver: TelemetryScopeResolver = new TelemetryScopeResolver(),
    private readonly costRepository: SessionCostDataStore = new SessionCostRepository(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly outcomeInventoryService: OutcomeInventoryService = new OutcomeInventoryService(),
    private readonly requestValidator: TelemetryRequestValidator = new TelemetryRequestValidator(
      undefined,
      undefined,
      nameValidator,
    ),
    private readonly usageExtractor: SessionCostUsageExtractor = new SessionCostUsageExtractor(
      undefined,
      walletGuard,
    ),
  ) {}

  /**
   * Freezes an immutable analysis scope from seed selectors, optional `through`
   * cutoff, and optional `outcomes` / `outcomesFile`. Never overwrites an
   * existing scope name (`SCOPE_ALREADY_EXISTS`).
   */
  async createScope(rawInput: unknown): Promise<TelemetryResult<ScopeCreateResult>> {
    const validated = this.normalizeCreateRequest(rawInput);
    if (!validated.ok) return validated;
    const req = validated.value;

    try {
      // 1. Validate scope name explicitly through FrozenScopeNameValidator.
      const checkedName = this.nameValidator.validate(req.scopeName, 'scope');
      if (!checkedName.ok) return checkedName;
      const scopeName = checkedName.value;

      // 2. Load optional outcome inventory before freezing.
      let outcomeInventory: NormalizedOutcomeInventory | null = null;
      if (req.outcomes !== undefined || req.outcomesFile !== null) {
        const loaded = await this.outcomeInventoryService.load({
          scope:        null,
          outcomes:     req.outcomes,
          outcomesFile: req.outcomesFile,
        });
        if (!loaded.ok) return loaded;
        outcomeInventory = loaded.value;
      }

      // 3. Atomically capture (through_iso, through_transcript_id, through_chat_seq) in ONE SQL round-trip (MF-5).
      const watermarks = await this.repository.captureLiveWatermarks(req.through);

      // 4. Resolve live boundary at the exact captured watermarks.
      const resolved = await this.scopeResolver.resolveLive({
        seedIds:             req.seedIds,
        through:             watermarks.throughIso,
        throughTranscriptId: watermarks.throughTranscriptId,
        throughChatSeq:      watermarks.throughChatSeq,
        outcomeInventory,
      });
      if (!resolved.ok) return resolved;

      const boundary = resolved.value;
      if (boundary.resolvedThreadIds.length === 0 && boundary.resolvedJobIds.length === 0) {
        if (boundary.coverage.timedOutSources.length > 0) {
          return {
            ok:    false,
            error: {
              code:    'NOT_FOUND',
              message: 'Scope resolution timed out before any sessions or jobs could be resolved; retry creating the scope.',
              field:   null,
            },
          };
        }
        return { ok: false, error: FrozenScopeService.GENERIC_SESSION_NOT_FOUND_ERROR };
      }

      const coverage = this.cloneCoverage(boundary.coverage);

      // 5. Snapshot un-transcripted sulla_settings fallback rows at freeze time (GAP-A3-1).
      const frozenSettingsFallback = await this.captureFrozenSettingsFallback(
        boundary,
        watermarks.throughIso,
        watermarks.throughTranscriptId,
        coverage,
      );

      // 6. Compute deterministic canonical SHA-256 manifest digest.
      const outcomeSourceHash = boundary.outcomeInventory?.sourceHash ?? null;
      const manifestDigest = this.computeManifestDigest({
        schemaVersion:          FrozenScopeService.SCHEMA_VERSION,
        scopeName,
        through:                watermarks.throughIso,
        throughTranscriptId:    watermarks.throughTranscriptId,
        throughChatSeq:         watermarks.throughChatSeq,
        seedIds:                boundary.seedIds,
        resolvedThreadIds:      boundary.resolvedThreadIds,
        resolvedJobIds:         boundary.resolvedJobIds,
        canonicalThreadMap:     boundary.canonicalThreadMap,
        treeNodes:              boundary.treeNodes,
        pricingContext:         boundary.pricingContext,
        outcomeInventory:       boundary.outcomeInventory,
        outcomeSourceHash,
        frozenSettingsFallback,
      });

      const insertInput: FrozenScopeInsertInput = {
        scopeName,
        schemaVersion:          FrozenScopeService.SCHEMA_VERSION,
        throughAt:              watermarks.throughIso,
        throughIso:             watermarks.throughIso,
        throughTranscriptId:    watermarks.throughTranscriptId,
        throughChatSeq:         watermarks.throughChatSeq,
        seedIds:                boundary.seedIds,
        resolvedThreadIds:      boundary.resolvedThreadIds,
        resolvedJobIds:         boundary.resolvedJobIds,
        canonicalThreadMap:     boundary.canonicalThreadMap,
        treeNodes:              boundary.treeNodes,
        pricingContext:         boundary.pricingContext,
        outcomeInventory:       boundary.outcomeInventory,
        outcomeSourceHash,
        frozenSettingsFallback,
        coverage,
        manifestDigest,
      };

      // 7. Defense-in-depth wallet seal check BEFORE persisting.
      this.walletGuard.assertNoWalletLeak(insertInput, undefined, 'frozen scope create');

      // 8. Immutable INSERT (duplicate scope name -> SCOPE_ALREADY_EXISTS, original untouched).
      const inserted = await this.repository.insertImmutable(insertInput);
      if (!inserted.ok) return inserted;

      const manifest = this.toManifest(inserted.value);
      this.walletGuard.assertNoWalletLeak(manifest, undefined, 'frozen scope manifest');

      return {
        ok:    true,
        value: {
          created: true,
          scope:   manifest,
        },
      };
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: FrozenScopeService.GENERIC_SESSION_NOT_FOUND_ERROR };
      }
      throw error;
    }
  }

  /**
   * Resolves a persisted immutable frozen scope into a `TelemetryBoundary`
   * for `SessionTelemetryFacade`. Returns identical generic `NOT_FOUND` for
   * missing, malformed, wallet-touching, or zero-surviving-thread scopes.
   */
  async resolveFrozenScope(scopeName: string): Promise<TelemetryResult<TelemetryBoundary>> {
    const validated = this.nameValidator.validate(scopeName, 'scope');
    if (!validated.ok) {
      return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
    }

    const row = await this.repository.findByName(validated.value);
    if (!row) {
      return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
    }

    if (row.resolvedThreadIds.length === 0 && row.resolvedJobIds.length === 0) {
      return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
    }

    const boundary: TelemetryBoundary = {
      boundaryKind:           'frozen_scope',
      scopeName:              row.scopeName,
      seedIds:                row.seedIds,
      resolvedThreadIds:      row.resolvedThreadIds,
      resolvedJobIds:         row.resolvedJobIds,
      canonicalThreadMap:     row.canonicalThreadMap,
      treeNodes:              row.treeNodes,
      through:                row.throughIso,
      throughTranscriptId:    row.throughTranscriptId,
      throughChatSeq:         row.throughChatSeq,
      pricingContext:         row.pricingContext,
      outcomeInventory:       row.outcomeInventory,
      frozenSettingsFallback: row.frozenSettingsFallback,
      coverage:               this.cloneCoverage(row.coverage),
    };

    try {
      this.walletGuard.assertNoWalletLeak(boundary, undefined, 'frozen scope resolve');
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
      }
      throw error;
    }

    return { ok: true, value: boundary };
  }

  /** Returns the immutable manifest for a single named frozen scope, or generic `NOT_FOUND`. */
  async showScope(rawInput: string | ScopeShowRequest | unknown): Promise<TelemetryResult<ScopeShowResult>> {
    let scopeName: string;
    if (typeof rawInput === 'string') {
      scopeName = rawInput;
    } else if (
      rawInput
      && typeof rawInput === 'object'
      && !Array.isArray(rawInput)
      && typeof (rawInput as Record<string, unknown>).scopeName === 'string'
      && (rawInput as Record<string, unknown>).scope === undefined
    ) {
      scopeName = (rawInput as Record<string, unknown>).scopeName as string;
    } else {
      const validatedReq = this.requestValidator.validateScopeShow(rawInput);
      if (!validatedReq.ok) return validatedReq;
      scopeName = validatedReq.value.scopeName;
    }

    const checkedName = this.nameValidator.validate(scopeName, 'scope');
    if (!checkedName.ok) {
      return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
    }

    const row = await this.repository.findByName(checkedName.value);
    if (!row || !this.isRecordWalletSafe(row)) {
      return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
    }

    const manifest = this.toManifest(row);
    try {
      this.walletGuard.assertNoWalletLeak(manifest, undefined, 'frozen scope show');
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return { ok: false, error: FrozenScopeService.NOT_FOUND_ERROR };
      }
      throw error;
    }

    return { ok: true, value: { scope: manifest } };
  }

  /**
   * Lists immutable frozen scopes ordered newest-first, silently omitting any
   * scope touching wallet text or containing zero surviving threads/jobs.
   */
  async listScopes(rawInput: unknown = {}): Promise<TelemetryResult<ScopeListResult>> {
    const validated = this.requestValidator.validateScopeList(rawInput);
    if (!validated.ok) return validated;
    const { limit, offset } = validated.value;

    const { rows, totalCount } = await this.repository.listScopes(limit, offset);
    const items: FrozenScopeSummaryItem[] = [];
    let omitted = 0;

    for (const row of rows) {
      if (!this.isRecordWalletSafe(row)) {
        omitted += 1;
        continue;
      }
      const summary = this.toSummaryItem(row);
      try {
        this.walletGuard.assertNoWalletLeak(summary, undefined, 'frozen scope list item');
        items.push(summary);
      } catch (error) {
        if (error instanceof TelemetryWalletLeakError) {
          omitted += 1;
          continue;
        }
        throw error;
      }
    }

    const safeTotalCount = Math.max(items.length, totalCount - omitted);
    const hasMore = offset + rows.length < totalCount;

    return {
      ok:    true,
      value: {
        scopes:     items,
        limit,
        offset,
        totalCount: safeTotalCount,
        hasMore,
      },
    };
  }

  private normalizeCreateRequest(rawInput: unknown): TelemetryResult<ScopeCreateRequest> {
    if (
      rawInput
      && typeof rawInput === 'object'
      && !Array.isArray(rawInput)
      && (rawInput as Record<string, unknown>).scope === undefined
      && typeof (rawInput as Record<string, unknown>).scopeName === 'string'
    ) {
      const rec = rawInput as Record<string, unknown>;
      const mapped: Record<string, unknown> = {
        ...rec,
        scope: rec.scopeName,
      };
      delete mapped.scopeName;
      if (Array.isArray(rec.seedIds)) {
        const mergedIds: unknown[] = [];
        if (Array.isArray(rec.ids)) mergedIds.push(...rec.ids);
        mergedIds.push(...rec.seedIds);
        if (mergedIds.length > 0) {
          mapped.ids = mergedIds;
        }
        delete mapped.seedIds;
      }
      if (mapped.id === null) delete mapped.id;
      if (mapped.conversationId === null) delete mapped.conversationId;
      if (mapped.jobId === null) delete mapped.jobId;
      if (mapped.through === null) delete mapped.through;
      if (mapped.outcomesFile === null) delete mapped.outcomesFile;
      if (Array.isArray(mapped.ids) && mapped.ids.length === 0) delete mapped.ids;
      return this.requestValidator.validateScopeCreate(mapped);
    }

    return this.requestValidator.validateScopeCreate(rawInput);
  }

  private async captureFrozenSettingsFallback(
    boundary: TelemetryBoundary,
    throughIso: string,
    throughTranscriptId: string,
    coverage: TelemetryCoverage,
  ): Promise<FrozenSettingsThreadUsageRow[]> {
    const canonicalMap = new Map<string, string>();
    const aliasesByCanonical = new Map<string, string[]>();
    const survivingAliases = new Set<string>();
    const excludedThreadIds = new Set<string>();

    const register = (alias: string, canonical: string): void => {
      const a = alias.trim();
      const c = canonical.trim();
      if (!a || !c) return;
      if (this.walletGuard.touchesWalletText(a) || this.walletGuard.touchesWalletText(c)) {
        excludedThreadIds.add(a);
        excludedThreadIds.add(c);
        return;
      }
      canonicalMap.set(a, c);
      if (!canonicalMap.has(c)) canonicalMap.set(c, c);
      const list = aliasesByCanonical.get(c) ?? [];
      if (!list.includes(a)) list.push(a);
      if (!list.includes(c)) list.push(c);
      aliasesByCanonical.set(c, list);
      survivingAliases.add(a);
      survivingAliases.add(c);
    };

    for (const [alias, canonical] of Object.entries(boundary.canonicalThreadMap)) {
      register(alias, canonical);
    }
    for (const threadId of boundary.resolvedThreadIds) {
      register(threadId, boundary.canonicalThreadMap[threadId] ?? threadId);
    }
    for (const node of boundary.treeNodes) {
      register(node.threadId, node.threadId);
    }

    const queryThreadIds = [...survivingAliases].sort();
    if (queryThreadIds.length === 0) return [];

    const [cliBatch, llmBatch] = await Promise.all([
      this.safeCostQuery(
        'cli_usage',
        () => this.costRepository.fetchCliUsageEvents({
          threadIds:           queryThreadIds,
          throughIso,
          throughTranscriptId,
        }),
        coverage,
      ),
      this.safeCostQuery(
        'llm_calls',
        () => this.costRepository.fetchLlmCallResponses({
          threadIds:           queryThreadIds,
          throughIso,
          throughTranscriptId,
        }),
        coverage,
      ),
    ]);

    if (cliBatch.timedOut) {
      this.markFreezeTimeout(coverage, 'cli_usage');
    }
    if (llmBatch.timedOut) {
      this.markFreezeTimeout(coverage, 'llm_calls');
    }

    const cliExtracted = this.usageExtractor.extractCliUsage(cliBatch.rows, canonicalMap, excludedThreadIds);
    const llmExtracted = this.usageExtractor.extractLlmCallUsage(
      llmBatch.rows,
      canonicalMap,
      excludedThreadIds,
      cliExtracted.canonicalThreadsWithCliUsage,
    );

    const candidateAliases: string[] = [];
    const seen = new Set<string>();
    for (const [canonical, aliases] of aliasesByCanonical.entries()) {
      if (cliExtracted.canonicalThreadsWithCliUsage.has(canonical)) continue;
      if (llmExtracted.canonicalThreadsWithLlmUsage.has(canonical)) continue;
      for (const alias of aliases) {
        if (!seen.has(alias) && !excludedThreadIds.has(alias)) {
          seen.add(alias);
          candidateAliases.push(alias);
        }
      }
    }

    if (candidateAliases.length === 0) return [];
    candidateAliases.sort();

    const settingsBatch = await this.safeCostQuery(
      'settings_fallback',
      () => this.costRepository.fetchSettingsThreadUsageFallback({
        threadIds: candidateAliases,
      }),
      coverage,
    );
    if (settingsBatch.timedOut) {
      this.markFreezeTimeout(coverage, 'settings_fallback');
    }

    const frozenRows: FrozenSettingsThreadUsageRow[] = [];
    for (const row of settingsBatch.rows) {
      if (!survivingAliases.has(row.queriedThreadId)) continue;
      if (this.walletGuard.touchesWalletText([row.property, row.queriedThreadId, row.rawValue])) {
        continue;
      }
      frozenRows.push({
        property:        row.property,
        queriedThreadId: row.queriedThreadId,
        rawValue:        row.rawValue,
      });
    }

    frozenRows.sort((a, b) => {
      if (a.queriedThreadId !== b.queriedThreadId) {
        return a.queriedThreadId < b.queriedThreadId ? -1 : 1;
      }
      return a.property < b.property ? -1 : a.property > b.property ? 1 : 0;
    });

    return frozenRows;
  }

  private isRecordWalletSafe(row: FrozenScopeRecord): boolean {
    if (row.resolvedThreadIds.length === 0 && row.resolvedJobIds.length === 0) {
      return false;
    }
    if (!this.nameValidator.isValid(row.scopeName)) {
      return false;
    }
    try {
      this.walletGuard.assertNoWalletLeak(row, undefined, 'frozen scope record check');
      return true;
    } catch (error) {
      if (error instanceof TelemetryWalletLeakError) {
        return false;
      }
      throw error;
    }
  }

  private toManifest(row: FrozenScopeRecord): FrozenScopeManifest {
    return {
      scopeName:                   row.scopeName,
      schemaVersion:               row.schemaVersion,
      createdAt:                   row.createdAt,
      through:                     row.throughIso,
      throughTranscriptId:         row.throughTranscriptId,
      throughChatSeq:              row.throughChatSeq,
      seedIds:                     row.seedIds,
      resolvedThreadIds:           row.resolvedThreadIds,
      resolvedJobIds:              row.resolvedJobIds,
      canonicalThreadMap:          row.canonicalThreadMap,
      treeNodes:                   row.treeNodes,
      pricingContext:              row.pricingContext,
      outcomeInventory:            row.outcomeInventory,
      outcomeSourceHash:           row.outcomeSourceHash,
      frozenSettingsFallbackCount: row.frozenSettingsFallback.length,
      coverage:                    this.cloneCoverage(row.coverage),
      manifestDigest:              row.manifestDigest,
    };
  }

  private toSummaryItem(row: FrozenScopeRecord): FrozenScopeSummaryItem {
    return {
      scopeName:             row.scopeName,
      schemaVersion:         row.schemaVersion,
      createdAt:             row.createdAt,
      through:               row.throughIso,
      throughTranscriptId:   row.throughTranscriptId,
      throughChatSeq:        row.throughChatSeq,
      seedCount:             row.seedIds.length,
      threadCount:           row.treeNodes.length || row.resolvedThreadIds.length,
      jobCount:              row.resolvedJobIds.length,
      pricingCatalogVersion: row.pricingContext.version,
      pricingCatalogHash:    row.pricingContext.hash,
      hasOutcomes:           row.outcomeInventory !== null,
      outcomeSourceHash:     row.outcomeSourceHash,
      manifestDigest:        row.manifestDigest,
    };
  }

  private computeManifestDigest(payload: unknown): string {
    const canonicalJson = this.canonicalStringify(payload);
    return createHash('sha256').update(canonicalJson, 'utf8').digest('hex');
  }

  private canonicalStringify(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) {
      return `[${ value.map(item => this.canonicalStringify(item)).join(',') }]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${ entries.map(([k, v]) => `${ JSON.stringify(k) }:${ this.canonicalStringify(v) }`).join(',') }}`;
  }

  private async safeCostQuery<T>(
    sourceName: string,
    queryFn: () => Promise<{ readonly rows: readonly T[]; readonly timedOut: boolean }>,
    coverage: TelemetryCoverage,
  ): Promise<{ readonly rows: readonly T[]; readonly timedOut: boolean }> {
    try {
      return await queryFn();
    } catch (error) {
      if (this.isTimeoutError(error)) {
        this.markFreezeTimeout(coverage, sourceName);
        return { rows: [], timedOut: false };
      }
      throw error;
    }
  }

  private isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { code?: unknown; message?: unknown };
    if (record.code === '57014') return true;
    return typeof record.message === 'string'
      && /statement timeout|canceling statement due to statement timeout/i.test(record.message);
  }

  private markFreezeTimeout(coverage: TelemetryCoverage, sourceName: string): void {
    coverage.complete = false;
    if (!coverage.timedOutSources.includes(sourceName)) {
      coverage.timedOutSources.push(sourceName);
    }
    coverage.notes.push(`Query timed out while snapshotting ${ sourceName } during scope creation.`);
  }

  private cloneCoverage(source: TelemetryCoverage): TelemetryCoverage {
    return {
      complete:        source.complete,
      truncated:       source.truncated,
      capsHit:         [...source.capsHit],
      scannedRows:     source.scannedRows,
      threadCount:     source.threadCount,
      threadCap:       source.threadCap,
      depthCap:        source.depthCap,
      rowCap:          source.rowCap,
      timedOutSources: [...source.timedOutSources],
      fallbackThreads: [...source.fallbackThreads],
      notes:           [...source.notes],
    };
  }
}
