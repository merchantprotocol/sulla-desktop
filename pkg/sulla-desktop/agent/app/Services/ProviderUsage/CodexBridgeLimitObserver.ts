// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { UsageLimitSnapshot } from './ProviderUsageTypes';

/** Where observed Codex quota windows go; the default writes the provider usage ledger. */
export interface CodexLimitSink {
  record(snapshot: UsageLimitSnapshot): Promise<void>;
}

/**
 * Loads the provider usage module only when a window is actually recorded, so
 * the vault-broker bridge does not pull Postgres/Electron in at module load.
 */
export class LazyProviderUsageLimitSink implements CodexLimitSink {
  async record(snapshot: UsageLimitSnapshot): Promise<void> {
    await (await import('../../../usage/providerUsage')).recordCliLimitSnapshot('codex', snapshot);
  }
}

/**
 * Records the one Codex quota fact the bridge sees that carries no quota
 * headers: a plan usage cap's reset time. Header readings are recorded by
 * BridgeQuotaRecorder (via ProviderBridgeActivity.publishQuotaHeaders), so this
 * observer is only the fallback for a header-less usage-limit reply. Recording
 * never affects the provider request.
 */
export class CodexBridgeLimitObserver {
  constructor(
    private readonly sink: CodexLimitSink = new LazyProviderUsageLimitSink(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * A `usage_limit_reached` reply without quota headers still proves the plan
   * cap is exhausted until its reset. It is recorded as its own window because
   * the body does not say whether the 5-hour or the weekly window ran out.
   */
  observeUsageLimit(resetsInSeconds: number | undefined): void {
    if (resetsInSeconds === undefined || !Number.isFinite(resetsInSeconds) || resetsInSeconds < 0) return;
    const now = this.now();
    const capturedAt = now.toISOString();
    const snapshot: UsageLimitSnapshot = {
      providerId: 'codex',
      capturedAt,
      windows: [{
        id: 'usage_limit',
        label: 'Usage limit',
        usedPercent: 100,
        resetsAt: new Date(now.getTime() + resetsInSeconds * 1000).toISOString(),
        windowMinutes: null,
        capturedAt,
        source: 'live',
      }],
    };
    void this.sink.record(snapshot).catch(() => { /* quota capture never affects the provider request */ });
  }
}
