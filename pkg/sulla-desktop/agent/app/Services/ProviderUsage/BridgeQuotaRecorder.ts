// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderBridgeActivity, ProviderBridgeQuotaHeaders } from '../../../../vault-broker/ProviderBridgeActivity';
import type { ProviderLimitNormalizerRegistry } from './ProviderLimitNormalizers';
import type { UsageLimitSnapshot } from './ProviderUsageTypes';

type LimitRecorder = { recordLimit(providerId: string, snapshot: UsageLimitSnapshot): Promise<void> };
type LastRecord = { at: number; signature: string };

/**
 * Records the live quota a provider reports on each bridged response. In bridge
 * mode this is the only live Codex source: the app-server probe is skipped and an
 * exhausted account fails before any token_count event carries rate limits.
 */
export class BridgeQuotaRecorder {
  /** An unchanged reading is re-recorded at most this often, only to refresh its capture time. */
  private static readonly UNCHANGED_RECORD_INTERVAL_MS = 60_000;
  private readonly lastRecords = new Map<string, LastRecord>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly activity: Pick<ProviderBridgeActivity, 'subscribeQuotaHeaders'>,
    private readonly normalizers: Pick<ProviderLimitNormalizerRegistry, 'normalize'>,
    private readonly usage: LimitRecorder,
    private readonly now: () => Date,
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.activity.subscribeQuotaHeaders((reading) => this.record(reading));
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private record(reading: ProviderBridgeQuotaHeaders): void {
    const snapshot = this.normalizers.normalize(reading.providerId, { headers: reading.headers });
    if (!snapshot) return;
    const at = this.now().getTime();
    const signature = snapshot.windows
      .map((window) => `${ window.id }:${ window.usedPercent }:${ window.resetsAt ?? '' }:${ window.windowMinutes ?? '' }`)
      .sort()
      .join('|');
    const last = this.lastRecords.get(reading.providerId);
    if (last && last.signature === signature && at - last.at < BridgeQuotaRecorder.UNCHANGED_RECORD_INTERVAL_MS) return;
    this.lastRecords.set(reading.providerId, { at, signature });
    this.usage.recordLimit(reading.providerId, snapshot).catch(() => {
      // A failed write leaves the previous reading in place; the next response retries.
      this.lastRecords.delete(reading.providerId);
    });
  }
}
