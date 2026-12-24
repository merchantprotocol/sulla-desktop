// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderUsageSummary, UsageLimitReport } from './ProviderUsageTypes';
import type { ProviderQuotaInsight } from './TokenInsightsTypes';

/**
 * Turns the limit reports from ProviderUsageService.limits() into per-provider quota rows.
 * State (live / stale / not_reported) is decided once by that service; this class never
 * re-classifies it, so the insights section and the limit cards can't disagree.
 * A null report means the provider has no limit source and gets no row, matching the limit cards.
 */
export class QuotaInsightProjector {
  project(
    limits: Readonly<Record<string, UsageLimitReport | null>>,
    providers: readonly ProviderUsageSummary[],
  ): ProviderQuotaInsight[] {
    const rows: ProviderQuotaInsight[] = [];
    for (const [providerId, report] of Object.entries(limits)) {
      if (!report) continue;
      const providerLabel = providers.find((provider) => provider.id === providerId)?.label ?? providerId;
      if (report.state === 'not_reported' || !report.windows.length) {
        rows.push({
          key: `${providerId}:not_reported`,
          providerId,
          providerLabel,
          windowId: null,
          windowLabel: 'Quota',
          usedPercent: null,
          resetsAt: null,
          capturedAt: report.capturedAt,
          state: 'not_reported',
          staleReason: null,
        });
        continue;
      }
      for (const window of report.windows) {
        rows.push({
          key: `${providerId}:${window.id}`,
          providerId,
          providerLabel,
          windowId: window.id,
          windowLabel: window.label,
          usedPercent: Number.isFinite(window.usedPercent) ? Math.max(0, Math.min(100, window.usedPercent)) : null,
          resetsAt: window.resetsAt,
          capturedAt: window.capturedAt ?? null,
          state: window.state,
          staleReason: window.staleReason,
        });
      }
    }
    return rows;
  }
}
