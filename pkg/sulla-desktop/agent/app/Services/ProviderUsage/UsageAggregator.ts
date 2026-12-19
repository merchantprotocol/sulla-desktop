// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import { PricingCatalog } from './PricingCatalog';
import type {
  CliUsageRecord,
  DailyUsageSummary,
  ModelUsageSummary,
  NormalizedUsageRecord,
  ProviderUsageSummary,
  UnpricedModelUsage,
  UsageAggregate,
  UsagePricingCoverage,
  UsageProviderDefinition,
} from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';

interface MeasuredUsageRecord {
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  priced: boolean;
}

export class UsageAggregator extends Service {
  constructor(
    private readonly pricing: PricingCatalog,
    private readonly codec: UsageRecordCodec,
    private readonly now: () => Date,
  ) {
    super();
  }

  provider(provider: UsageProviderDefinition, records: NormalizedUsageRecord[]): ProviderUsageSummary {
    return { id: provider.id, label: provider.label, records: records.length, ...this.aggregate(records) };
  }

  aggregate(records: ReadonlyArray<CliUsageRecord | NormalizedUsageRecord>): UsageAggregate {
    const result: UsageAggregate = {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0,
      cacheSavingsUsd: 0,
      pricedTokens: 0,
    };
    for (const record of records) {
      const measured = this.measureRecord(record);
      result.totalTokens += measured.total;
      result.inputTokens += measured.input;
      result.outputTokens += measured.output;
      result.cacheReadTokens += measured.cacheRead;
      result.cacheWriteTokens += measured.cacheWrite;
      result.estimatedCostUsd += measured.estimatedCostUsd;
      result.cacheSavingsUsd += measured.cacheSavingsUsd;
      result.pricedTokens += measured.priced ? measured.total : 0;
    }
    return result;
  }

  pricingCoverage(records: ReadonlyArray<NormalizedUsageRecord>, referenceTime: string): UsagePricingCoverage {
    let pricedTokens = 0;
    let unpricedTokens = 0;
    const unpricedGroups = new Map<string, UnpricedModelUsage>();

    for (const record of records) {
      const measured = this.measureRecord(record);
      if (measured.priced) {
        pricedTokens += measured.total;
      } else {
        unpricedTokens += measured.total;
        const model = record.model || '(unknown model)';
        const key = `${record.providerId}\u0000${model}`;
        const existing = unpricedGroups.get(key);
        if (existing) {
          existing.totalTokens += measured.total;
          existing.requestCount += 1;
        } else {
          unpricedGroups.set(key, {
            providerId: record.providerId,
            model,
            totalTokens: measured.total,
            requestCount: 1,
          });
        }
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

  models(records: NormalizedUsageRecord[]): ModelUsageSummary[] {
    const groups = new Map<string, NormalizedUsageRecord[]>();
    for (const record of records) {
      const model = record.model || '(unknown model)';
      const key = `${record.providerId}\u0000${model}`;
      const group = groups.get(key) ?? [];
      group.push(record);
      groups.set(key, group);
    }
    return [...groups.values()]
      .map((group) => {
        const aggregate = this.aggregate(group);
        const providerId = group[0].providerId;
        const eligible = providerId === 'codex'
          ? aggregate.inputTokens
          : aggregate.inputTokens + aggregate.cacheReadTokens;
        return {
          providerId,
          providerLabel: group[0].providerLabel,
          model: group[0].model || '(unknown model)',
          records: group.length,
          ...aggregate,
          cacheHitRate: eligible > 0 ? aggregate.cacheReadTokens / eligible : 0,
          estimatedCostPerMillionTokens:
            aggregate.pricedTokens > 0 ? (aggregate.estimatedCostUsd / aggregate.pricedTokens) * 1_000_000 : null,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);
  }

  private measureRecord(record: CliUsageRecord | NormalizedUsageRecord): MeasuredUsageRecord {
    const input = this.codec.finite(record.input_tokens);
    const output = this.codec.finite(record.output_tokens);
    const rawCacheRead = this.codec.finite(record.cache_read_input_tokens ?? record.cached_input_tokens);
    const cacheWrite = this.codec.finite(record.cache_creation_input_tokens);
    const total = this.codec.finite(record.total_tokens) || input + output;
    const providerId = 'providerId' in record ? record.providerId : undefined;
    const isCodex = providerId === 'codex';
    const cacheRead = isCodex ? Math.min(input, rawCacheRead) : rawCacheRead;
    const billingInput = isCodex ? Math.max(0, input - cacheRead) : input;
    const estimate = this.pricing.estimate(record, total, billingInput, output, cacheRead, cacheWrite);
    return {
      total,
      input,
      output,
      cacheRead,
      cacheWrite,
      estimatedCostUsd: estimate.cost,
      cacheSavingsUsd: estimate.cacheSavings,
      priced: estimate.priced,
    };
  }

  daily(records: NormalizedUsageRecord[], since: Date): DailyUsageSummary[] {
    const days = this.daysSince(since);
    for (const record of records) {
      days.get(this.dateKey(new Date(record.ts)))?.push(record);
    }
    return [...days].map(([date, group]) => ({
      date,
      ...this.aggregate(group),
      providers: this.dailyProviders(group),
    }));
  }

  private daysSince(since: Date): Map<string, NormalizedUsageRecord[]> {
    const days = new Map<string, NormalizedUsageRecord[]>();
    const cursor = new Date(since);
    cursor.setHours(0, 0, 0, 0);
    const today = this.now();
    today.setHours(0, 0, 0, 0);
    while (cursor <= today) {
      days.set(this.dateKey(cursor), []);
      cursor.setDate(cursor.getDate() + 1);
    }
    return days;
  }

  private dailyProviders(records: NormalizedUsageRecord[]) {
    return [...new Set(records.map((record) => record.providerId))]
      .map((id) => ({
        id,
        label: records.find((record) => record.providerId === id)?.providerLabel ?? this.codec.humanize(id),
        totalTokens: this.aggregate(records.filter((record) => record.providerId === id)).totalTokens,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);
  }

  private dateKey(date: Date): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
