// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { ProviderUsageStore } from '../../Repositories/ProviderUsageRepository';
import type { ProviderUsageRecordRepository } from '../../Repositories/ProviderUsageRecordRepository';
import type {
  MeterableUsageRow,
  NormalizedUsageRecord,
  ProviderUsageSummary,
  UsageLimitReport,
  UsageProviderDefinition,
  UsageSummary,
} from './ProviderUsageTypes';
import { QuotaFreshness } from './QuotaFreshness';
import { UsageAggregator, type UsageGroup } from './UsageAggregator';
import { UsageRecordCodec } from './UsageRecordCodec';
import { MeterableUsageNormalizer, UsageSourceNormalizerRegistry } from './UsageSourceStrategies';

export type UsageLedgerReader = Pick<ProviderUsageRecordRepository, 'aggregateByProviderModel' | 'aggregateByDay'>;

/**
 * Builds `sulla models/usage`. Token numbers come from the `provider_usage_records`
 * ledger via indexed SQL aggregates (no record cap, no rows loaded into JS), unioned
 * with meterable API rows, which stay in their own table and are not mirrored.
 */
export class UsageSummaryBuilder extends Service {
  /** Tolerates small clock skew between the writer's timestamp and this read. */
  private static readonly FUTURE_SKEW_MS = 60_000;

  constructor(
    private readonly repository: ProviderUsageStore,
    private readonly ledger: UsageLedgerReader,
    private readonly sources: UsageSourceNormalizerRegistry,
    private readonly meterable: MeterableUsageNormalizer,
    private readonly aggregator: UsageAggregator,
    private readonly codec: UsageRecordCodec,
    private readonly providers: Readonly<Record<string, UsageProviderDefinition>>,
    private readonly now: () => Date,
    private readonly freshness: QuotaFreshness = new QuotaFreshness(now),
  ) {
    super();
  }

  async build(hours = 24, profileId = 'default', providerFilter?: string): Promise<UsageSummary> {
    const safeHours = Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24 * 31) : 24;
    const now = this.now();
    const since = new Date(now.getTime() - safeHours * 60 * 60 * 1000);
    const normalizedFilter = providerFilter ? this.meterable.canonicalProviderId(providerFilter) : undefined;
    const definitions = Object.values(this.providers).filter(
      (provider) => !normalizedFilter || provider.id === normalizedFilter,
    );
    const until = new Date(now.getTime() + UsageSummaryBuilder.FUTURE_SKEW_MS);
    const meterableRows = await this.repository.meterableRecords(profileId, since).catch(() => []);
    const records = (
      await Promise.all(
        definitions
          .filter((provider) => provider.usageSource.kind === 'meterable')
          .map((provider) =>
            this.sources.normalize(provider, {
              since,
              meterable: meterableRows,
            }),
          ),
      )
    ).flat();
    if (!normalizedFilter) {
      this.appendUnregisteredMeterableRecords(records, meterableRows);
    } else if (definitions.length === 0) {
      this.appendUnregisteredMeterableRecords(records, meterableRows, normalizedFilter);
    }
    const keep = (providerId: string) => !normalizedFilter || providerId === normalizedFilter;
    const label = (providerId: string) => this.providers[providerId]?.label ?? this.codec.humanize(providerId);
    const [modelTotals, dailyTotals] = await Promise.all([
      this.ledger.aggregateByProviderModel(since, until),
      this.ledger.aggregateByDay(since, until, this.aggregator.dayTimeZone),
    ]);
    const meterableGroups = this.aggregator.fromRecords(records);
    const groups = [
      ...this.aggregator.fromLedger(modelTotals.filter((item) => keep(item.providerId)), label),
      ...meterableGroups,
    ];
    const dailyGroups = [
      ...this.aggregator.fromLedger(dailyTotals.filter((item) => keep(item.providerId)), label),
      ...meterableGroups,
    ];
    const generatedAt = now.toISOString();
    return {
      generatedAt,
      windowHours: safeHours,
      profileId,
      totals: this.aggregator.aggregate(groups),
      providers: this.providerSummaries(definitions, groups),
      models: this.aggregator.models(groups),
      daily: this.aggregator.daily(dailyGroups, since),
      limits: await this.limits(definitions),
      pricing: this.aggregator.pricingCoverage(groups, generatedAt),
    };
  }

  private appendUnregisteredMeterableRecords(
    records: NormalizedUsageRecord[],
    meterableRows: MeterableUsageRow[],
    onlyProviderId?: string,
  ): void {
    const registeredMeterableIds = new Set(
      Object.values(this.providers).flatMap((provider) =>
        provider.usageSource.kind === 'meterable' ? [provider.usageSource.providerId] : [],
      ),
    );
    const dedicatedSourceIds = new Set(
      Object.values(this.providers).flatMap((provider) =>
        provider.usageSource.kind === 'settings' ? [provider.id] : [],
      ),
    );
    for (const row of meterableRows) {
      const id = this.meterable.providerId(row);
      if (!id || registeredMeterableIds.has(id) || dedicatedSourceIds.has(id)) {
        continue;
      }
      if (onlyProviderId && id !== onlyProviderId) {
        continue;
      }
      records.push(
        this.meterable.convert(row, {
          id,
          label: this.codec.humanize(id),
          usageSource: { kind: 'meterable', providerId: id },
        }),
      );
    }
  }

  private providerSummaries(
    definitions: UsageProviderDefinition[],
    groups: UsageGroup[],
  ): ProviderUsageSummary[] {
    // Every configured provider is listed, with zeros when it has no usage in the window.
    const summaries = definitions.map((provider) =>
      this.aggregator.provider(
        provider,
        groups.filter((group) => group.providerId === provider.id),
      ),
    );
    const configuredIds = new Set(definitions.map((provider) => provider.id));
    const dynamicIds = [...new Set(groups.map((group) => group.providerId))].filter((id) => !configuredIds.has(id));
    for (const id of dynamicIds) {
      const bucket = groups.filter((group) => group.providerId === id);
      summaries.push(
        this.aggregator.provider(
          {
            id,
            label: bucket[0]?.providerLabel ?? this.codec.humanize(id),
            usageSource: { kind: 'meterable', providerId: id },
          },
          bucket,
        ),
      );
    }
    return summaries;
  }

  private async limits(definitions: UsageProviderDefinition[]): Promise<Record<string, UsageLimitReport | null>> {
    const limits: Record<string, UsageLimitReport | null> = {};
    for (const provider of definitions) {
      // A provider with a limit source always reports: live, stale (with a reason) or
      // not_reported. Null is reserved for providers that have no quota concept.
      limits[provider.id] = provider.limitSource
        ? this.freshness.report(
          provider.id,
          this.codec.snapshot(await this.repository.setting(provider.limitSource.key, null)),
        )
        : null;
    }
    return limits;
  }
}
