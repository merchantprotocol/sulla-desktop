// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import { PricingCatalog } from './PricingCatalog';
import type {
  DailyProviderTokenTotals,
  DailyUsageSummary,
  ModelUsageSummary,
  NormalizedUsageRecord,
  ProviderModelTokenTotals,
  ProviderUsageSummary,
  UnpricedModelUsage,
  UsageAggregate,
  UsagePricingCoverage,
  UsageProviderDefinition,
} from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';
import { UsageTokenSplit } from './UsageTokenSplit';

/**
 * One aggregated bucket of usage (a provider + model, optionally a day) in T3 columns.
 * Ledger buckets come from SQL aggregates; meterable API rows become one bucket each.
 */
export interface UsageGroup {
  providerId: string;
  providerLabel: string;
  model: string | null;
  date: string | null;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  records: number;
}

interface MeasuredGroup {
  total: number;
  cacheSavingsUsd: number;
  priced: boolean;
}

/** Builds the `models/usage` aggregates from usage buckets without ever loading ledger rows. */
export class UsageAggregator extends Service {
  constructor(
    private readonly pricing: PricingCatalog,
    private readonly codec: UsageRecordCodec,
    private readonly now: () => Date,
    private readonly split: UsageTokenSplit = new UsageTokenSplit(codec),
    private readonly timeZone = 'America/Los_Angeles',
  ) {
    super();
  }

  /** Wraps ledger SQL aggregates (by provider/model or by day/provider/model) as buckets. */
  fromLedger(
    totals: ReadonlyArray<ProviderModelTokenTotals | DailyProviderTokenTotals>,
    label: (providerId: string) => string,
  ): UsageGroup[] {
    return totals.map((item) => ({
      providerId: item.providerId,
      providerLabel: label(item.providerId),
      model: item.model,
      date: 'date' in item ? item.date : null,
      uncachedInputTokens: item.uncachedInputTokens,
      cacheReadTokens: item.cacheReadTokens,
      cacheWriteTokens: item.cacheWriteTokens,
      outputTokens: item.outputTokens,
      estimatedCostUsd: item.estimatedCostUsd,
      records: item.records,
    }));
  }

  /** Converts meterable API rows (not mirrored into the ledger) into buckets with the same T3 split. */
  fromRecords(records: ReadonlyArray<NormalizedUsageRecord>): UsageGroup[] {
    return records.map((record) => {
      const columns = this.split.split(record.providerId, record);
      const estimate = this.pricing.estimate(
        record,
        this.split.total(columns),
        columns.uncachedInputTokens,
        columns.outputTokens,
        columns.cacheReadTokens,
        columns.cacheWriteTokens,
      );
      return {
        providerId: record.providerId,
        providerLabel: record.providerLabel,
        model: record.model || null,
        date: this.dateKey(new Date(record.ts)),
        ...columns,
        estimatedCostUsd: estimate.priced ? estimate.cost : 0,
        records: 1,
      };
    });
  }

  provider(provider: UsageProviderDefinition, groups: ReadonlyArray<UsageGroup>): ProviderUsageSummary {
    const aggregate = this.aggregate(groups);
    return {
      id: provider.id,
      label: provider.label,
      records: groups.reduce((sum, group) => sum + group.records, 0),
      ...aggregate,
    };
  }

  aggregate(groups: ReadonlyArray<UsageGroup>): UsageAggregate {
    const result: UsageAggregate = {
      totalTokens: 0,
      inputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0,
      cacheSavingsUsd: 0,
      pricedTokens: 0,
    };
    for (const group of groups) {
      const measured = this.measure(group);
      result.totalTokens += measured.total;
      result.inputTokens += group.uncachedInputTokens;
      result.uncachedInputTokens += group.uncachedInputTokens;
      result.outputTokens += group.outputTokens;
      result.cacheReadTokens += group.cacheReadTokens;
      result.cacheWriteTokens += group.cacheWriteTokens;
      result.estimatedCostUsd += group.estimatedCostUsd;
      result.cacheSavingsUsd += measured.cacheSavingsUsd;
      result.pricedTokens += measured.priced ? measured.total : 0;
    }
    return result;
  }

  pricingCoverage(groups: ReadonlyArray<UsageGroup>, referenceTime: string): UsagePricingCoverage {
    let pricedTokens = 0;
    let unpricedTokens = 0;
    const unpricedGroups = new Map<string, UnpricedModelUsage>();

    for (const group of groups) {
      const measured = this.measure(group);
      if (measured.priced) {
        pricedTokens += measured.total;
        continue;
      }
      unpricedTokens += measured.total;
      const model = group.model || '(unknown model)';
      const key = `${group.providerId}\u0000${model}`;
      const existing = unpricedGroups.get(key);
      if (existing) {
        existing.totalTokens += measured.total;
        existing.requestCount += group.records;
      } else {
        unpricedGroups.set(key, {
          providerId: group.providerId,
          model,
          totalTokens: measured.total,
          requestCount: group.records,
        });
      }
    }

    const totalTokens = pricedTokens + unpricedTokens;
    const unpricedModels = [...unpricedGroups.values()].sort((left, right) => {
      if (right.totalTokens !== left.totalTokens) return right.totalTokens - left.totalTokens;
      if (right.requestCount !== left.requestCount) return right.requestCount - left.requestCount;
      if (left.providerId !== right.providerId) return left.providerId < right.providerId ? -1 : 1;
      return left.model < right.model ? -1 : left.model > right.model ? 1 : 0;
    });
    const pricingCoverageRatio = totalTokens > 0
      ? pricedTokens / totalTokens
      : unpricedModels.length === 0 ? 1 : 0;

    return {
      catalogVersion: this.pricing.version,
      catalogHash: this.pricing.hash,
      referenceTime,
      pricedTokens,
      unpricedTokens,
      totalTokens,
      pricingCoverageRatio,
      unpricedModels,
    };
  }

  models(groups: ReadonlyArray<UsageGroup>): ModelUsageSummary[] {
    const byModel = new Map<string, UsageGroup[]>();
    for (const group of groups) {
      const key = `${group.providerId}\u0000${group.model || '(unknown model)'}`;
      const bucket = byModel.get(key) ?? [];
      bucket.push(group);
      byModel.set(key, bucket);
    }
    return [...byModel.values()]
      .map((bucket) => {
        const aggregate = this.aggregate(bucket);
        // Same definition for every provider: cache reads over all non-written input.
        const eligible = aggregate.uncachedInputTokens + aggregate.cacheReadTokens;
        return {
          providerId: bucket[0].providerId,
          providerLabel: bucket[0].providerLabel,
          model: bucket[0].model || '(unknown model)',
          records: bucket.reduce((sum, group) => sum + group.records, 0),
          ...aggregate,
          cacheHitRate: eligible > 0 ? aggregate.cacheReadTokens / eligible : 0,
          estimatedCostPerMillionTokens:
            aggregate.pricedTokens > 0 ? (aggregate.estimatedCostUsd / aggregate.pricedTokens) * 1_000_000 : null,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);
  }

  /** Daily buckets (calendar days in America/Los_Angeles) from `since` through today; empty days stay zero. */
  daily(groups: ReadonlyArray<UsageGroup>, since: Date): DailyUsageSummary[] {
    const days = new Map<string, UsageGroup[]>();
    for (const date of this.daysSince(since)) days.set(date, []);
    for (const group of groups) {
      if (group.date) days.get(group.date)?.push(group);
    }
    return [...days].map(([date, bucket]) => ({
      date,
      ...this.aggregate(bucket),
      providers: this.dailyProviders(bucket),
    }));
  }

  dateKey(date: Date): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? '';
    return `${part('year')}-${part('month')}-${part('day')}`;
  }

  get dayTimeZone(): string {
    return this.timeZone;
  }

  private measure(group: UsageGroup): MeasuredGroup {
    const total = group.uncachedInputTokens + group.cacheReadTokens + group.cacheWriteTokens + group.outputTokens;
    const estimate = this.pricing.estimate(
      { ts: '', model: group.model ?? undefined, cost_usd: group.estimatedCostUsd },
      total,
      group.uncachedInputTokens,
      group.outputTokens,
      group.cacheReadTokens,
      group.cacheWriteTokens,
    );
    return { total, cacheSavingsUsd: estimate.cacheSavings, priced: estimate.priced };
  }

  private daysSince(since: Date): string[] {
    const keys = new Set<string>();
    const end = this.now().getTime();
    // Step half a day so DST's 23h/25h days can never skip a calendar date.
    for (let cursor = since.getTime(); cursor <= end; cursor += 12 * 60 * 60 * 1000) {
      keys.add(this.dateKey(new Date(cursor)));
    }
    keys.add(this.dateKey(new Date(end)));
    return [...keys];
  }

  private dailyProviders(groups: ReadonlyArray<UsageGroup>) {
    const totals = new Map<string, { id: string; label: string; totalTokens: number }>();
    for (const group of groups) {
      const entry = totals.get(group.providerId) ?? { id: group.providerId, label: group.providerLabel, totalTokens: 0 };
      entry.totalTokens += group.uncachedInputTokens + group.cacheReadTokens + group.cacheWriteTokens + group.outputTokens;
      totals.set(group.providerId, entry);
    }
    return [...totals.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  }
}
