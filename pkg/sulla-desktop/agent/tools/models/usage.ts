// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ModelUsageSummary, UsagePricingCoverage, UsageSummary } from '../../app/Services/ProviderUsage/ProviderUsageTypes';
import { getTokenInsights, getUsageSummary } from '../../usage/providerUsage';
import type { TokenInsights } from '../../usage/providerUsage';
import { BaseTool, ToolResponse } from '../base';

export class ModelsUsageWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const provider = typeof input.provider === 'string' && input.provider.trim()
      ? input.provider.trim()
      : undefined;
    const model = typeof input.model === 'string' && input.model.trim()
      ? input.model.trim()
      : undefined;
    const profileId = typeof input.profile_id === 'string' && input.profile_id.trim()
      ? input.profile_id.trim()
      : 'default';
    const hours = typeof input.hours === 'number' && Number.isFinite(input.hours) && input.hours > 0
      ? input.hours
      : 24;
    // TokenInsights is a separate, heavier fleet-wide query: build it only on request.
    const wantsInsights = input.view === 'insights' || input.include_insights === true;
    const [summary, insights] = await Promise.all([
      getUsageSummary(hours, profileId, provider),
      wantsInsights ? this.insights(hours, profileId) : Promise.resolve(undefined),
    ]);
    const filteredModels = model ? summary.models.filter(row => row.model === model) : summary.models;
    const pricing = summary.pricing
      ? this.pricingForModels(summary, filteredModels, model)
      : undefined;

    return {
      successBoolean: true,
      responseString: JSON.stringify({
        source: 'Local Sulla usage telemetry and meterable usage ledger',
        note: 'Costs are API-equivalent estimates, not subscription charges or a provider bill. A missing limit snapshot means the provider CLI has not emitted limit data yet.',
        columns: 'Same meaning for every provider: inputTokens (= uncachedInputTokens) is input NOT served from cache; cacheReadTokens; cacheWriteTokens; outputTokens (includes reasoning). totalTokens = uncached + cache read + cache write + output. Codex rows are per-turn deltas. Daily buckets are America/Los_Angeles days.',
        filters: { provider: provider ?? null, model: model ?? null },
        ...summary,
        ...(pricing ? { pricing } : {}),
        models: filteredModels,
        // Append-only, opt-in (view:'insights' or include_insights:true): "Where tokens went"
        // (fleet-wide; provider/model filters don't apply).
        ...(insights ? { insights } : {}),
      }, null, 2),
    };
  }

  private async insights(hours: number, profileId: string): Promise<TokenInsights | { unavailable: string }> {
    try {
      return await getTokenInsights({ windowHours: hours, profileId });
    } catch (error) {
      // Insights must never break the existing usage answer.
      return { unavailable: error instanceof Error ? error.message : 'Token insights could not be computed.' };
    }
  }

  private pricingForModels(
    summary: UsageSummary,
    filteredModels: ReadonlyArray<ModelUsageSummary>,
    model?: string,
  ): UsagePricingCoverage {
    if (!model) {
      return summary.pricing;
    }
    const unpricedModels = summary.pricing.unpricedModels.filter(row => row.model === model);
    const totalTokens = filteredModels.reduce((sum, row) => sum + row.totalTokens, 0);
    const pricedTokens = filteredModels.reduce((sum, row) => sum + row.pricedTokens, 0);
    const unpricedTokens = Math.max(0, totalTokens - pricedTokens);
    const pricingCoverageRatio = totalTokens > 0
      ? pricedTokens / totalTokens
      : unpricedModels.length === 0 ? 1 : 0;
    return {
      ...summary.pricing,
      pricedTokens,
      unpricedTokens,
      totalTokens,
      pricingCoverageRatio,
      unpricedModels,
    };
  }
}
