// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CodexRateLimitHeaders, type RateLimitHeaderSource } from './CodexRateLimitHeaders';
import type { UsageLimitSnapshot } from './ProviderUsageTypes';

/** Where observed Codex quota windows go; the default writes the provider usage ledger. */
export interface CodexLimitSink {
  normalize(event: unknown): Promise<UsageLimitSnapshot | null>;
  record(snapshot: UsageLimitSnapshot): Promise<void>;
}

/**
 * Loads the provider usage module only when a window is actually recorded, so
 * the vault-broker bridge does not pull Postgres/Electron in at module load.
 */
export class LazyProviderUsageLimitSink implements CodexLimitSink {
  async normalize(event: unknown): Promise<UsageLimitSnapshot | null> {
    return (await import('../../../usage/providerUsage')).normalizeCodexLimitSnapshot(event);
  }

  async record(snapshot: UsageLimitSnapshot): Promise<void> {
    await (await import('../../../usage/providerUsage')).recordCliLimitSnapshot('codex', snapshot);
  }
}

/**
 * Captures live Codex quota windows from the provider bridge: the rate-limit
 * headers on each upstream reply, and the reset time of a plan usage cap when
 * the reply carries no headers. Recording never affects the provider request.
 */
export class CodexBridgeLimitObserver {
  private static readonly MIN_RECORD_INTERVAL_MS = 60_000;
  private lastRecordedAt = 0;
  private lastFingerprint = '';

  constructor(
    private readonly headers: CodexRateLimitHeaders = new CodexRateLimitHeaders(),
    private readonly sink: CodexLimitSink = new LazyProviderUsageLimitSink(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** True when the reply carried Codex quota headers (they are recorded in the background). */
  observeResponse(headers: RateLimitHeaderSource): boolean {
    const event = this.headers.toEvent(headers);
    if (!event) return false;
    const fingerprint = JSON.stringify(event);
    const nowMs = this.now().getTime();
    // Each model call returns the same windows; skip identical repeats inside a minute.
    if (fingerprint === this.lastFingerprint && nowMs - this.lastRecordedAt < CodexBridgeLimitObserver.MIN_RECORD_INTERVAL_MS) {
      return true;
    }
    this.lastFingerprint = fingerprint;
    this.lastRecordedAt = nowMs;
    void this.sink.normalize(event)
      .then((snapshot) => (snapshot ? this.sink.record(snapshot) : undefined))
      .catch(() => { /* quota capture never affects the provider request */ });
    return true;
  }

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
