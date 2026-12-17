// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PricingCatalog, type ResolvedPricingTier } from '../../app/Services/ProviderUsage/PricingCatalog';
import {
  SessionCostRepository,
  type CostSourceBatchResult,
  type SessionCostDataStore,
} from '../../database/models/SessionCostRepository';
import { SessionCostProviderNormalizer } from './SessionCostProviderNormalizer';
import {
  SessionCostUsageExtractor,
  type ExtractedUsageEvent,
} from './SessionCostUsageExtractor';
import type {
  NormalizedOutcomeInventory,
  SessionCostBucket,
  SessionCostContributor,
  SessionCostReader,
  SessionCostReport,
  SessionCostTokens,
  SessionOutcomeUnitEconomics,
  SessionPricingCoverage,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryTreeNode,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

/** Optional runtime tuning for SessionCostService. */
export interface SessionCostServiceOptions {
  readonly statementTimeoutMs?: number;
  readonly threadBatchSize?: number;
  readonly rowCap?: number;
}

interface PricedUsageEvent {
  readonly event: ExtractedUsageEvent;
  readonly totalTokens: number;
  readonly costUsd: number;
  readonly cacheSavingsUsd: number;
  readonly priced: boolean;
  readonly pricingRuleId: string | null;
  readonly pricingTier: ResolvedPricingTier;
  readonly pricedTokens: number;
  readonly unpricedTokens: number;
  readonly pricedCalls: number;
  readonly unpricedCalls: number;
}

interface MutableTokenAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}

interface MutableDominanceMetric {
  costUsd: number;
  totalTokens: number;
}

interface MutableContributorAccumulator {
  readonly canonicalThreadId: string;
  readonly tokens: MutableTokenAccumulator;
  costUsd: number;
  cacheSavingsUsd: number;
  pricedCalls: number;
  unpricedCalls: number;
  readonly providerStats: Map<string, MutableDominanceMetric>;
  readonly modelStats: Map<string, MutableDominanceMetric>;
}

interface MutableBucketAccumulator {
  readonly key: string;
  readonly provider: string | null;
  readonly model: string | null;
  readonly tokens: MutableTokenAccumulator;
  pricedTokens: number;
  unpricedTokens: number;
  costUsd: number;
  cacheSavingsUsd: number;
  callCount: number;
  unpricedCalls: number;
  readonly ruleIds: Set<string>;
  readonly tierTokens: Record<ResolvedPricingTier, number>;
}

/**
 * Computes per-session, job-tree, and project cost reports plus optional
 * cost-per-accepted-outcome unit economics for a resolved `TelemetryBoundary`.
 *
 * Implements `SessionCostReader` from `TelemetryTypes.ts` with deterministic
 * `PricingCatalog.fromSnapshot(boundary.pricingContext)` replay, alias and
 * CLI/LLM deduplication, `sulla_settings` aggregate fallback for un-transcripted
 * threads (e.g. Antigravity), honest `TelemetryCoverage`, and defense-in-depth
 * crypto-wallet seal enforcement.
 */
export class SessionCostService implements SessionCostReader {
  private static readonly UNKNOWN_MODEL_LABEL = '(unknown model)';
  private static readonly UNKNOWN_PROVIDER_KEY = 'unknown';
  private static readonly PAST_WATERMARK_SKEW_MS = 5_000;

  constructor(
    private readonly repository: SessionCostDataStore = new SessionCostRepository(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly extractor: SessionCostUsageExtractor = new SessionCostUsageExtractor(
      new SessionCostProviderNormalizer(),
      walletGuard,
    ),
    private readonly clock: () => Date = () => new Date(),
    private readonly options: SessionCostServiceOptions = {},
  ) {}

  /** Computes a deterministic, wallet-sealed cost report for `boundary`. */
  async readCost(boundary: TelemetryBoundary): Promise<SessionCostReport> {
    const catalog = PricingCatalog.fromSnapshot(boundary.pricingContext);
    const coverage = this.cloneCoverage(boundary.coverage);
    const rowCap = this.resolveRowCap(boundary.coverage.rowCap);
    const batchSize = this.options.threadBatchSize ?? SessionCostRepository.DEFAULT_THREAD_BATCH_SIZE;
    const timeoutMs = this.options.statementTimeoutMs ?? SessionCostRepository.DEFAULT_STATEMENT_TIMEOUT_MS;

    const {
      canonicalMap,
      aliasesByCanonical,
      queryThreadIds,
      nodeByCanonical,
      excludedThreadIds,
      excludedJobIds,
    } = this.prepareScope(boundary);

    const allExcludedIds = new Set<string>([...excludedThreadIds, ...excludedJobIds]);

    if (queryThreadIds.length === 0) {
      return this.assembleReport({
        boundary,
        catalog,
        pricedEvents: [],
        nodeByCanonical,
        excludedThreadIds,
        excludedJobIds,
        allExcludedIds,
        coverage,
      });
    }

    // 1. Fetch CLI usage/init rows and llm_call response rows in bounded batches.
    const [cliBatch, llmBatch] = await Promise.all([
      this.safeReadSource(
        'cli_usage',
        () => this.repository.fetchCliUsageEvents({
          threadIds:           queryThreadIds,
          throughIso:          boundary.through,
          throughTranscriptId: boundary.throughTranscriptId,
          rowCap,
          batchSize,
          timeoutMs,
        }),
        coverage,
      ),
      this.safeReadSource(
        'llm_calls',
        () => this.repository.fetchLlmCallResponses({
          threadIds:           queryThreadIds,
          throughIso:          boundary.through,
          throughTranscriptId: boundary.throughTranscriptId,
          rowCap,
          batchSize,
          timeoutMs,
        }),
        coverage,
      ),
    ]);

    this.applyBatchCoverage('cli_usage', cliBatch, rowCap, coverage);
    this.applyBatchCoverage('llm_calls', llmBatch, rowCap, coverage);

    // 2. Extract Claude + Codex CLI usage (strictly per-turn Claude usage, cumulative deltas for Codex).
    const cliExtracted = this.extractor.extractCliUsage(cliBatch.rows, canonicalMap, excludedThreadIds);
    let cliEvents: readonly ExtractedUsageEvent[] = cliExtracted.events;

    // 2b. Only for rare Claude `result` rows with empty/generic model across all 4 tiers, run targeted assistant lookup.
    if (cliExtracted.pendingAssistantLookups.length > 0) {
      const assistantBatch = await this.safeReadSource(
        'cli_assistant_model_fallback',
        () => this.repository.fetchPrecedingAssistantModels({
          targets: cliExtracted.pendingAssistantLookups,
          batchSize,
          timeoutMs,
        }),
        coverage,
      );
      this.applyBatchCoverage('cli_assistant_model_fallback', assistantBatch, rowCap, coverage);

      const assistantModelByResultId = new Map<string, string>();
      for (const row of assistantBatch.rows) {
        if (row.assistantModel) {
          assistantModelByResultId.set(row.resultId, row.assistantModel);
        }
      }
      cliEvents = this.extractor.applyAssistantFallbackModels(cliEvents, assistantModelByResultId);
    }

    // 3. Extract llm_call usage with provider resolution and CLI deduplication.
    const llmExtracted = this.extractor.extractLlmCallUsage(
      llmBatch.rows,
      canonicalMap,
      excludedThreadIds,
      cliExtracted.canonicalThreadsWithCliUsage,
    );

    // 4. Settings fallback ONLY for surviving non-wallet canonical threads with ZERO transcript usage rows.
    const fallbackCandidateAliases: string[] = [];
    const seenFallbackAlias = new Set<string>();
    for (const [canonicalThreadId, aliases] of aliasesByCanonical.entries()) {
      if (cliExtracted.canonicalThreadsWithCliUsage.has(canonicalThreadId)) continue;
      if (llmExtracted.canonicalThreadsWithLlmUsage.has(canonicalThreadId)) continue;
      for (const alias of aliases) {
        if (!seenFallbackAlias.has(alias)) {
          seenFallbackAlias.add(alias);
          fallbackCandidateAliases.push(alias);
        }
      }
    }

    let fallbackEvents: readonly ExtractedUsageEvent[] = [];
    if (fallbackCandidateAliases.length > 0) {
      fallbackCandidateAliases.sort();
      if (boundary.boundaryKind === 'frozen_scope') {
        const candidateAliasSet = new Set<string>(fallbackCandidateAliases);
        const frozenRows = (boundary.frozenSettingsFallback ?? []).filter(
          row => candidateAliasSet.has(row.queriedThreadId),
        );
        const fallbackExtracted = this.extractor.extractSettingsFallbackUsage(
          frozenRows,
          canonicalMap,
          excludedThreadIds,
        );
        fallbackEvents = fallbackExtracted.events;
        this.recordFallbackProvenance(boundary, fallbackExtracted.fallbackCanonicalThreadIds, coverage);
      } else {
        const settingsBatch = await this.safeReadSource(
          'settings_fallback',
          () => this.repository.fetchSettingsThreadUsageFallback({
            threadIds: fallbackCandidateAliases,
            batchSize,
            timeoutMs,
          }),
          coverage,
        );
        this.applyBatchCoverage('settings_fallback', settingsBatch, rowCap, coverage);

        const fallbackExtracted = this.extractor.extractSettingsFallbackUsage(
          settingsBatch.rows,
          canonicalMap,
          excludedThreadIds,
        );
        fallbackEvents = fallbackExtracted.events;
        this.recordFallbackProvenance(boundary, fallbackExtracted.fallbackCanonicalThreadIds, coverage);
      }
    }

    // 5. Price every normalized usage event through the frozen/boundary PricingCatalog snapshot.
    const allEvents: ExtractedUsageEvent[] = [
      ...cliEvents,
      ...llmExtracted.events,
      ...fallbackEvents,
    ];
    const pricedEvents = allEvents.map(event => this.priceEvent(event, catalog));

    return this.assembleReport({
      boundary,
      catalog,
      pricedEvents,
      nodeByCanonical,
      excludedThreadIds,
      excludedJobIds,
      allExcludedIds,
      coverage,
    });
  }

  private prepareScope(boundary: TelemetryBoundary): {
    readonly canonicalMap: Map<string, string>;
    readonly aliasesByCanonical: Map<string, string[]>;
    readonly queryThreadIds: string[];
    readonly nodeByCanonical: Map<string, TelemetryTreeNode>;
    readonly excludedThreadIds: Set<string>;
    readonly excludedJobIds: Set<string>;
  } {
    const excludedThreadIds = new Set<string>();
    const excludedJobIds = new Set<string>();

    // Defense-in-depth wallet check on tree nodes and thread IDs.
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
    for (const node of boundary.treeNodes) {
      const nodeBlocked = this.walletGuard.touchesWalletText([
        node.threadId,
        node.jobId,
        node.agentId,
        node.label,
        node.status,
      ]);
      if (nodeBlocked) {
        excludedThreadIds.add(node.threadId);
        if (node.jobId) excludedJobIds.add(node.jobId);
      }
    }

    const safeTreeNodes = this.walletGuard.filterTreeNodes(
      boundary.treeNodes,
      excludedThreadIds,
      excludedJobIds,
    );
    const nodeByCanonical = new Map<string, TelemetryTreeNode>();
    for (const node of safeTreeNodes) {
      nodeByCanonical.set(node.threadId, node);
    }

    const canonicalMap = new Map<string, string>();
    const aliasesByCanonical = new Map<string, string[]>();
    const queryThreadIdSet = new Set<string>();

    const registerAlias = (alias: string, canonical: string): void => {
      const trimmedAlias = alias.trim();
      const trimmedCanonical = canonical.trim();
      if (!trimmedAlias || !trimmedCanonical) return;
      if (excludedThreadIds.has(trimmedAlias) || excludedThreadIds.has(trimmedCanonical)) {
        excludedThreadIds.add(trimmedAlias);
        excludedThreadIds.add(trimmedCanonical);
        return;
      }
      if (this.walletGuard.touchesWalletText(trimmedAlias) || this.walletGuard.touchesWalletText(trimmedCanonical)) {
        excludedThreadIds.add(trimmedAlias);
        excludedThreadIds.add(trimmedCanonical);
        return;
      }

      canonicalMap.set(trimmedAlias, trimmedCanonical);
      if (!canonicalMap.has(trimmedCanonical)) {
        canonicalMap.set(trimmedCanonical, trimmedCanonical);
      }

      const list = aliasesByCanonical.get(trimmedCanonical) ?? [];
      if (!list.includes(trimmedAlias)) list.push(trimmedAlias);
      if (!list.includes(trimmedCanonical)) list.push(trimmedCanonical);
      aliasesByCanonical.set(trimmedCanonical, list);

      queryThreadIdSet.add(trimmedAlias);
      queryThreadIdSet.add(trimmedCanonical);
    };

    for (const [alias, canonical] of rawCanonicalEntries) {
      registerAlias(alias, canonical);
    }
    for (const threadId of boundary.resolvedThreadIds) {
      const canonical = boundary.canonicalThreadMap?.[threadId] ?? threadId;
      registerAlias(threadId, canonical);
    }
    for (const node of safeTreeNodes) {
      registerAlias(node.threadId, node.threadId);
    }

    return {
      canonicalMap,
      aliasesByCanonical,
      queryThreadIds: [...queryThreadIdSet].sort(),
      nodeByCanonical,
      excludedThreadIds,
      excludedJobIds,
    };
  }

  private priceEvent(event: ExtractedUsageEvent, catalog: PricingCatalog): PricedUsageEvent {
    const totalTokens = event.freshInputTokens
      + event.cacheReadTokens
      + event.cacheWriteTokens
      + event.outputTokens;

    if (event.source === 'settings_fallback' && event.model === null) {
      if (event.recordedCostUsd > 0) {
        return {
          event,
          totalTokens,
          costUsd:         event.recordedCostUsd,
          cacheSavingsUsd: 0,
          priced:          true,
          pricingRuleId:   null,
          pricingTier:     'family_equivalent',
          pricedTokens:    totalTokens,
          unpricedTokens:  0,
          pricedCalls:     event.callCount,
          unpricedCalls:   0,
        };
      }
      return {
        event,
        totalTokens,
        costUsd:         0,
        cacheSavingsUsd: 0,
        priced:          false,
        pricingRuleId:   null,
        pricingTier:     'unpriced',
        pricedTokens:    0,
        unpricedTokens:  totalTokens,
        pricedCalls:     0,
        unpricedCalls:   event.callCount,
      };
    }

    const detailed = catalog.estimateBillableTokensWithMeta(event.model ?? '', {
      freshInputTokens: event.freshInputTokens,
      cacheReadTokens:  event.cacheReadTokens,
      cacheWriteTokens: event.cacheWriteTokens,
      outputTokens:     event.outputTokens,
    });

    if (detailed.priced) {
      return {
        event,
        totalTokens,
        costUsd:         detailed.cost,
        cacheSavingsUsd: detailed.cacheSavings,
        priced:          true,
        pricingRuleId:   detailed.pricingRuleId,
        pricingTier:     detailed.pricingTier,
        pricedTokens:    totalTokens,
        unpricedTokens:  0,
        pricedCalls:     event.callCount,
        unpricedCalls:   0,
      };
    }

    return {
      event,
      totalTokens,
      costUsd:         0,
      cacheSavingsUsd: 0,
      priced:          false,
      pricingRuleId:   null,
      pricingTier:     'unpriced',
      pricedTokens:    0,
      unpricedTokens:  totalTokens,
      pricedCalls:     0,
      unpricedCalls:   event.callCount,
    };
  }

  private assembleReport(params: {
    readonly boundary: TelemetryBoundary;
    readonly catalog: PricingCatalog;
    readonly pricedEvents: readonly PricedUsageEvent[];
    readonly nodeByCanonical: ReadonlyMap<string, TelemetryTreeNode>;
    readonly excludedThreadIds: ReadonlySet<string>;
    readonly excludedJobIds: ReadonlySet<string>;
    readonly allExcludedIds: ReadonlySet<string>;
    readonly coverage: TelemetryCoverage;
  }): SessionCostReport {
    const {
      boundary,
      catalog,
      pricedEvents,
      nodeByCanonical,
      excludedThreadIds,
      excludedJobIds,
      allExcludedIds,
      coverage,
    } = params;

    const totalTokensAcc = this.emptyTokens();
    let totalCostUsd = 0;
    let totalCacheSavingsUsd = 0;
    let pricedCalls = 0;
    let unpricedCalls = 0;
    let pricedTokens = 0;
    let unpricedTokens = 0;
    const tierTokens: Record<ResolvedPricingTier, number> = {
      published_list:    0,
      family_equivalent: 0,
      unpriced:          0,
    };
    const unpricedModelsSet = new Set<string>();

    const contributorMap = new Map<string, MutableContributorAccumulator>();
    const modelBucketMap = new Map<string, MutableBucketAccumulator>();
    const providerBucketMap = new Map<string, MutableBucketAccumulator>();

    for (const item of pricedEvents) {
      const { event } = item;

      // Scrub any unexpected wallet strings in model/provider labels defensively.
      const safeProvider = this.walletGuard.scrubSafeLabel(event.provider, null);
      const safeModel = this.walletGuard.scrubSafeLabel(event.model, null);

      this.addTokens(totalTokensAcc, event, item.totalTokens);
      totalCostUsd += item.costUsd;
      totalCacheSavingsUsd += item.cacheSavingsUsd;
      pricedCalls += item.pricedCalls;
      unpricedCalls += item.unpricedCalls;
      pricedTokens += item.pricedTokens;
      unpricedTokens += item.unpricedTokens;
      tierTokens[item.pricingTier] += item.totalTokens;

      if (!item.priced) {
        unpricedModelsSet.add(safeModel ?? SessionCostService.UNKNOWN_MODEL_LABEL);
      }

      // Accumulate contributor row per canonicalThreadId.
      let contributor = contributorMap.get(event.canonicalThreadId);
      if (!contributor) {
        contributor = {
          canonicalThreadId: event.canonicalThreadId,
          tokens:            this.emptyTokens(),
          costUsd:           0,
          cacheSavingsUsd:   0,
          pricedCalls:       0,
          unpricedCalls:     0,
          providerStats:     new Map(),
          modelStats:        new Map(),
        };
        contributorMap.set(event.canonicalThreadId, contributor);
      }
      this.addTokens(contributor.tokens, event, item.totalTokens);
      contributor.costUsd += item.costUsd;
      contributor.cacheSavingsUsd += item.cacheSavingsUsd;
      contributor.pricedCalls += item.pricedCalls;
      contributor.unpricedCalls += item.unpricedCalls;
      if (safeProvider) {
        this.recordDominance(contributor.providerStats, safeProvider, item.costUsd, item.totalTokens);
      }
      if (safeModel) {
        this.recordDominance(contributor.modelStats, safeModel, item.costUsd, item.totalTokens);
      }

      // Accumulate byModel bucket.
      const modelKey = `${ safeProvider ?? SessionCostService.UNKNOWN_PROVIDER_KEY }:${ safeModel ?? SessionCostService.UNKNOWN_MODEL_LABEL }`;
      this.accumulateBucket(modelBucketMap, modelKey, safeProvider, safeModel, item);

      // Accumulate byProvider bucket.
      const providerKey = safeProvider ?? SessionCostService.UNKNOWN_PROVIDER_KEY;
      this.accumulateBucket(providerBucketMap, providerKey, safeProvider, null, item);
    }

    const rawContributors: SessionCostContributor[] = [...contributorMap.values()].map((acc) => {
      const node = nodeByCanonical.get(acc.canonicalThreadId);
      return {
        threadId:          acc.canonicalThreadId,
        canonicalThreadId: acc.canonicalThreadId,
        jobId:             node?.jobId ? this.walletGuard.scrubSafeLabel(node.jobId, null) : null,
        agentId:           node?.agentId ? this.walletGuard.scrubSafeLabel(node.agentId, null) : null,
        label:             this.walletGuard.scrubSafeLabel(node?.label, null),
        provider:          this.pickDominantKey(acc.providerStats),
        model:             this.pickDominantKey(acc.modelStats),
        tokens:            this.freezeTokens(acc.tokens),
        costUsd:           acc.costUsd,
        cacheSavingsUsd:   acc.cacheSavingsUsd,
        pricedCalls:       acc.pricedCalls,
        unpricedCalls:     acc.unpricedCalls,
      };
    });

    const contributors = this.walletGuard
      .filterCostContributors(rawContributors, excludedThreadIds, excludedJobIds)
      .sort((left, right) => {
        if (right.costUsd !== left.costUsd) return right.costUsd - left.costUsd;
        if (right.tokens.totalTokens !== left.tokens.totalTokens) {
          return right.tokens.totalTokens - left.tokens.totalTokens;
        }
        return left.canonicalThreadId < right.canonicalThreadId
          ? -1
          : left.canonicalThreadId > right.canonicalThreadId
            ? 1
            : 0;
      });

    const byModel = this.finalizeBuckets(modelBucketMap);
    const byProvider = this.finalizeBuckets(providerBucketMap);

    const tokens = this.freezeTokens(totalTokensAcc);
    const pricingCoverage: SessionPricingCoverage = {
      catalogVersion:    catalog.version,
      catalogHash:       catalog.hash,
      pricedTokens,
      unpricedTokens,
      totalTokens:       tokens.totalTokens,
      pricedCoveragePct: tokens.totalTokens > 0
        ? Number(((pricedTokens / tokens.totalTokens) * 100).toFixed(2))
        : null,
      unpricedModels:    [...unpricedModelsSet].sort(),
      tiers:             {
        published_list:    tierTokens.published_list,
        family_equivalent: tierTokens.family_equivalent,
        unpriced:          tierTokens.unpriced,
      },
    };

    const unitEconomics = this.computeUnitEconomics(
      boundary.outcomeInventory,
      totalCostUsd,
      tokens.totalTokens,
    );

    const report: SessionCostReport = {
      boundaryKind:         boundary.boundaryKind,
      scopeName:            this.walletGuard.scrubSafeLabel(boundary.scopeName, null),
      through:              boundary.through,
      pricingReferenceTime: boundary.pricingContext.referenceTime,
      pricingCatalogVersion: catalog.version,
      pricingCatalogHash:   catalog.hash,
      pricingCoverage,
      totalCostUsd,
      totalCacheSavingsUsd,
      tokens,
      pricedCalls,
      unpricedCalls,
      contributors,
      byModel,
      byProvider,
      unitEconomics,
      coverage,
    };

    this.walletGuard.assertNoWalletLeak(report, allExcludedIds, 'session cost report');
    return report;
  }

  private computeUnitEconomics(
    inventory: NormalizedOutcomeInventory | null,
    totalCostUsd: number,
    totalTokens: number,
  ): SessionOutcomeUnitEconomics | null {
    if (!inventory) return null;
    return {
      acceptedCount:       inventory.acceptedCount,
      notAcceptedCount:    inventory.notAcceptedCount,
      totalCount:          inventory.totalCount,
      costPerAcceptedUsd:  inventory.acceptedCount > 0 ? totalCostUsd / inventory.acceptedCount : null,
      costPerOutcomeUsd:   inventory.totalCount > 0 ? totalCostUsd / inventory.totalCount : null,
      tokensPerAccepted:   inventory.acceptedCount > 0 ? totalTokens / inventory.acceptedCount : null,
      sourceKind:          inventory.sourceKind,
      sourceRef:           this.walletGuard.scrubSafeLabel(inventory.sourceRef, null),
      sourceHash:          inventory.sourceHash,
      duplicatesCollapsed: inventory.duplicatesCollapsed,
    };
  }

  private accumulateBucket(
    map: Map<string, MutableBucketAccumulator>,
    key: string,
    provider: string | null,
    model: string | null,
    item: PricedUsageEvent,
  ): void {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        key,
        provider,
        model,
        tokens:          this.emptyTokens(),
        pricedTokens:    0,
        unpricedTokens:  0,
        costUsd:         0,
        cacheSavingsUsd: 0,
        callCount:       0,
        unpricedCalls:   0,
        ruleIds:         new Set(),
        tierTokens:      {
          published_list:    0,
          family_equivalent: 0,
          unpriced:          0,
        },
      };
      map.set(key, bucket);
    }

    this.addTokens(bucket.tokens, item.event, item.totalTokens);
    bucket.pricedTokens += item.pricedTokens;
    bucket.unpricedTokens += item.unpricedTokens;
    bucket.costUsd += item.costUsd;
    bucket.cacheSavingsUsd += item.cacheSavingsUsd;
    bucket.callCount += item.pricedCalls + item.unpricedCalls;
    bucket.unpricedCalls += item.unpricedCalls;
    if (item.pricingRuleId) bucket.ruleIds.add(item.pricingRuleId);
    bucket.tierTokens[item.pricingTier] += item.totalTokens;
  }

  private finalizeBuckets(map: ReadonlyMap<string, MutableBucketAccumulator>): SessionCostBucket[] {
    return [...map.values()]
      .map((acc): SessionCostBucket => ({
        key:             acc.key,
        provider:        acc.provider,
        model:           acc.model,
        pricingRuleId:   acc.ruleIds.size === 1 ? [...acc.ruleIds][0] : null,
        pricingTier:     this.resolveBucketTier(acc.tierTokens, acc.pricedTokens),
        tokens:          this.freezeTokens(acc.tokens),
        pricedTokens:    acc.pricedTokens,
        unpricedTokens:  acc.unpricedTokens,
        costUsd:         acc.costUsd,
        cacheSavingsUsd: acc.cacheSavingsUsd,
        callCount:       acc.callCount,
        unpricedCalls:   acc.unpricedCalls,
      }))
      .sort((left, right) => {
        if (right.costUsd !== left.costUsd) return right.costUsd - left.costUsd;
        if (right.tokens.totalTokens !== left.tokens.totalTokens) {
          return right.tokens.totalTokens - left.tokens.totalTokens;
        }
        return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
      });
  }

  private resolveBucketTier(
    tierTokens: Readonly<Record<ResolvedPricingTier, number>>,
    pricedTokens: number,
  ): ResolvedPricingTier {
    if (pricedTokens <= 0) return 'unpriced';
    if (tierTokens.published_list > 0 && tierTokens.family_equivalent === 0) return 'published_list';
    if (tierTokens.family_equivalent > 0 && tierTokens.published_list === 0) return 'family_equivalent';
    return tierTokens.family_equivalent > tierTokens.published_list ? 'family_equivalent' : 'published_list';
  }

  private recordDominance(
    map: Map<string, MutableDominanceMetric>,
    key: string,
    costUsd: number,
    totalTokens: number,
  ): void {
    const existing = map.get(key);
    if (existing) {
      existing.costUsd += costUsd;
      existing.totalTokens += totalTokens;
      return;
    }
    map.set(key, { costUsd, totalTokens });
  }

  private pickDominantKey(map: ReadonlyMap<string, MutableDominanceMetric>): string | null {
    if (map.size === 0) return null;
    let bestKey: string | null = null;
    let bestCost = -1;
    let bestTokens = -1;

    for (const [key, metric] of map.entries()) {
      const better = bestKey === null
        || metric.costUsd > bestCost
        || (metric.costUsd === bestCost && metric.totalTokens > bestTokens)
        || (metric.costUsd === bestCost && metric.totalTokens === bestTokens && key < bestKey);
      if (better) {
        bestKey = key;
        bestCost = metric.costUsd;
        bestTokens = metric.totalTokens;
      }
    }
    return bestKey;
  }

  private recordFallbackProvenance(
    boundary: TelemetryBoundary,
    fallbackCanonicalThreadIds: readonly string[],
    coverage: TelemetryCoverage,
  ): void {
    if (fallbackCanonicalThreadIds.length === 0) return;

    for (const threadId of fallbackCanonicalThreadIds) {
      if (!coverage.fallbackThreads.includes(threadId)) {
        coverage.fallbackThreads.push(threadId);
      }
    }
    coverage.fallbackThreads.sort();

    const throughMs = Date.parse(boundary.through);
    const nowMs = this.clock().getTime();
    const isPastWatermark = Number.isFinite(throughMs)
      && throughMs < nowMs - SessionCostService.PAST_WATERMARK_SKEW_MS;

    if (boundary.boundaryKind === 'frozen_scope') {
      coverage.notes.push(
        `thread_aggregate_unbounded: ${ fallbackCanonicalThreadIds.length } un-transcripted thread(s) used frozen sulla_settings snapshot captured at scope freeze time; counts reflect the lifetime aggregate at freeze time.`,
      );
      return;
    }

    if (isPastWatermark) {
      coverage.notes.push(
        `thread_aggregate_unbounded: ${ fallbackCanonicalThreadIds.length } un-transcripted thread(s) used sulla_settings lifetime aggregate fallback against a past watermark (${ boundary.through }); counts are not clipped to the watermark.`,
      );
      return;
    }

    coverage.notes.push(
      `thread_aggregate_unbounded: ${ fallbackCanonicalThreadIds.length } un-transcripted thread(s) used sulla_settings aggregate fallback.`,
    );
  }

  private async safeReadSource<T>(
    sourceName: string,
    queryFn: () => Promise<CostSourceBatchResult<T>>,
    coverage: TelemetryCoverage,
  ): Promise<CostSourceBatchResult<T>> {
    try {
      return await queryFn();
    } catch (error) {
      if (this.isTimeoutError(error)) {
        this.markSourceTimedOut(sourceName, coverage);
        return { rows: [], scannedRows: 0, truncated: false, timedOut: false };
      }
      throw error;
    }
  }

  private applyBatchCoverage<T>(
    sourceName: string,
    batch: CostSourceBatchResult<T>,
    rowCap: number,
    coverage: TelemetryCoverage,
  ): void {
    coverage.scannedRows += batch.scannedRows;
    if (batch.timedOut) {
      this.markSourceTimedOut(sourceName, coverage);
    }
    if (batch.truncated) {
      coverage.complete = false;
      coverage.truncated = true;
      if (!coverage.capsHit.includes('row_cap')) {
        coverage.capsHit.push('row_cap');
      }
      coverage.notes.push(
        `Cost scan for ${ sourceName } reached rowCap (${ rowCap }); remaining rows were omitted.`,
      );
    }
  }

  private markSourceTimedOut(sourceName: string, coverage: TelemetryCoverage): void {
    coverage.complete = false;
    if (!coverage.timedOutSources.includes(sourceName)) {
      coverage.timedOutSources.push(sourceName);
    }
    coverage.notes.push(
      `Query timed out while reading ${ sourceName }; cost totals may be partial.`,
    );
  }

  private isTimeoutError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const record = error as { code?: unknown; message?: unknown };
    if (record.code === '57014') return true;
    return typeof record.message === 'string'
      && /statement timeout|canceling statement due to statement timeout/i.test(record.message);
  }

  private resolveRowCap(boundaryRowCap: number): number {
    if (typeof this.options.rowCap === 'number' && Number.isFinite(this.options.rowCap) && this.options.rowCap >= 1) {
      return Math.floor(this.options.rowCap);
    }
    if (typeof boundaryRowCap === 'number' && Number.isFinite(boundaryRowCap) && boundaryRowCap >= 1) {
      return Math.floor(boundaryRowCap);
    }
    return SessionCostRepository.DEFAULT_ROW_CAP;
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
      rowCap:          this.resolveRowCap(source.rowCap),
      timedOutSources: [...source.timedOutSources],
      fallbackThreads: [...source.fallbackThreads],
      notes:           [...source.notes],
    };
  }

  private emptyTokens(): MutableTokenAccumulator {
    return {
      inputTokens:      0,
      outputTokens:     0,
      cacheReadTokens:  0,
      cacheWriteTokens: 0,
      totalTokens:      0,
    };
  }

  private addTokens(acc: MutableTokenAccumulator, event: ExtractedUsageEvent, totalTokens: number): void {
    acc.inputTokens += event.freshInputTokens;
    acc.outputTokens += event.outputTokens;
    acc.cacheReadTokens += event.cacheReadTokens;
    acc.cacheWriteTokens += event.cacheWriteTokens;
    acc.totalTokens += totalTokens;
  }

  private freezeTokens(acc: MutableTokenAccumulator): SessionCostTokens {
    return {
      inputTokens:      acc.inputTokens,
      outputTokens:     acc.outputTokens,
      cacheReadTokens:  acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      totalTokens:      acc.totalTokens,
    };
  }
}
