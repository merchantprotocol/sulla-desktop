// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { UsageLimitWindow } from './ProviderUsageTypes';

export type QuotaFreshnessState = 'fresh' | 'stale' | 'missing';

/** One provider reading as the pacer and budget/status both see it. */
export interface QuotaReadingAssessment {
  state:          QuotaFreshnessState;
  weeklyWindow:   UsageLimitWindow | null;
  fiveHourWindow: UsageLimitWindow | null;
}

export class QuotaFreshness {
  private static readonly FIVE_HOUR_MAX_AGE_MS = 30 * 60 * 1000;
  private static readonly LONG_WINDOW_MAX_AGE_MS = 6 * 60 * 60 * 1000;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /**
   * The single freshness rule for a provider reading. The weekly window is what
   * pacing is defined by, so the reading is as fresh as its weekly window; the
   * 5-hour window is a supplementary guard and only decides the state when no
   * weekly window exists. (Claude Code often reports only the binding window.)
   */
  assess(windows: readonly UsageLimitWindow[]): QuotaReadingAssessment {
    const weeklyWindow = this.binding(windows.filter((window) =>
      /week|seven.?day|secondary/i.test(window.id) || (window.windowMinutes ?? 0) >= 24 * 60));
    const fiveHourWindow = this.binding(windows.filter((window) =>
      /five.?hour|5.?hour|primary/i.test(window.id) ||
      ((window.windowMinutes ?? 0) >= 240 && (window.windowMinutes ?? 0) <= 360)));
    const governing = weeklyWindow ?? fiveHourWindow;
    return { state: governing ? this.classify(governing) : 'missing', weeklyWindow, fiveHourWindow };
  }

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

  /** The most-used window of the current period; a rolled window only when nothing current exists. */
  private binding(candidates: UsageLimitWindow[]): UsageLimitWindow | null {
    const now = this.now().getTime();
    const current = candidates.filter((window) => Date.parse(window.resetsAt ?? '') > now);
    return (current.length ? current : candidates)
      .slice()
      .sort((left, right) => right.usedPercent - left.usedPercent)[0] ?? null;
  }
}
