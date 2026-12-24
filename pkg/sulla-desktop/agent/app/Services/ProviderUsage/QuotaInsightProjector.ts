// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderUsageSummary, UsageLimitSnapshot, UsageLimitWindow } from './ProviderUsageTypes';
import { QuotaFreshness } from './QuotaFreshness';
import type { ProviderQuotaInsight, QuotaState } from './TokenInsightsTypes';

/**
 * Turns the existing limit snapshots into per-provider quota rows.
 * A window is "live" only when proven fresh; anything unproven is "stale", never live.
 * A provider with a limit source but no snapshot is "not_reported".
 */
export class QuotaInsightProjector {
  constructor(private readonly freshness: QuotaFreshness) {}

  project(
    limits: Readonly<Record<string, UsageLimitSnapshot | null>>,
    providers: readonly ProviderUsageSummary[],
  ): ProviderQuotaInsight[] {
    const rows: ProviderQuotaInsight[] = [];
    for (const [providerId, snapshot] of Object.entries(limits)) {
      const providerLabel = providers.find((provider) => provider.id === providerId)?.label ?? providerId;
      const windows = snapshot?.windows ?? [];
      if (!windows.length) {
        rows.push({
          key: `${providerId}:not_reported`,
          providerId,
          providerLabel,
          windowId: null,
          windowLabel: 'Quota',
          usedPercent: null,
          resetsAt: null,
          capturedAt: snapshot?.capturedAt ?? null,
          state: 'not_reported',
        });
        continue;
      }
      for (const window of windows) {
        rows.push({
          key: `${providerId}:${window.id}`,
          providerId,
          providerLabel,
          windowId: window.id,
          windowLabel: window.label,
          usedPercent: Number.isFinite(window.usedPercent) ? Math.max(0, Math.min(100, window.usedPercent)) : null,
          resetsAt: window.resetsAt,
          capturedAt: window.capturedAt ?? null,
          state: this.state(window),
        });
      }
    }
    return rows;
  }

  private state(window: UsageLimitWindow): QuotaState {
    // Story B attaches an explicit state; honour it when present.
    const explicit = (window as UsageLimitWindow & { state?: unknown }).state;
    if (explicit === 'live' || explicit === 'stale' || explicit === 'not_reported') return explicit;
    return this.freshness.classify(window) === 'fresh' ? 'live' : 'stale';
  }
}
