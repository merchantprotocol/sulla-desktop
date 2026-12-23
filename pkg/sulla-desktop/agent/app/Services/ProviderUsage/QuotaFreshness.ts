// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { UsageLimitWindow } from './ProviderUsageTypes';

export type QuotaFreshnessState = 'fresh' | 'stale' | 'missing';

export class QuotaFreshness {
  private static readonly FIVE_HOUR_MAX_AGE_MS = 30 * 60 * 1000;
  private static readonly LONG_WINDOW_MAX_AGE_MS = 6 * 60 * 60 * 1000;

  constructor(private readonly now: () => Date = () => new Date()) {}

  classify(window: UsageLimitWindow): QuotaFreshnessState {
    const resetAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    const capturedAt = window.capturedAt ? Date.parse(window.capturedAt) : Number.NaN;
    if (
      !Number.isFinite(resetAt) ||
      !Number.isFinite(capturedAt) ||
      typeof window.windowMinutes !== 'number' ||
      !Number.isFinite(window.windowMinutes) ||
      window.windowMinutes <= 0
    ) {
      return 'missing';
    }

    const now = this.now().getTime();
    if (resetAt <= now || capturedAt > now) return 'stale';
    const windowStart = resetAt - window.windowMinutes * 60 * 1000;
    if (capturedAt < windowStart) return 'stale';
    const maxAge = window.windowMinutes >= 24 * 60
      ? QuotaFreshness.LONG_WINDOW_MAX_AGE_MS
      : QuotaFreshness.FIVE_HOUR_MAX_AGE_MS;
    return now - capturedAt <= maxAge ? 'fresh' : 'stale';
  }
}
