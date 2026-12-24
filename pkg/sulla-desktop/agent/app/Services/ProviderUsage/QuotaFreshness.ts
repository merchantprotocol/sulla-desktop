// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  UsageLimitReport,
  UsageLimitSnapshot,
  UsageLimitStaleReason,
  UsageLimitWindow,
  UsageLimitWindowReport,
} from './ProviderUsageTypes';

export type QuotaFreshnessState = 'fresh' | 'stale' | 'missing';

/** One provider reading as the pacer and budget/status both see it. */
export interface QuotaReadingAssessment {
  state:          QuotaFreshnessState;
  weeklyWindow:   UsageLimitWindow | null;
  fiveHourWindow: UsageLimitWindow | null;
}

/**
 * Decides whether a captured quota window may be shown or trusted as live.
 * Pacing (assess/classify) is the one rule the heartbeat pacer and budget/status
 * share: 30 minutes for 5-hour windows, 6 hours for longer windows. Display
 * (assessWindow/report) is stricter: a window is never shown live once its reset
 * time has passed or once its capture is more than an hour old.
 */
export class QuotaFreshness {
  /** No window older than this is ever shown as live. */
  static readonly LIVE_MAX_AGE_MS = 60 * 60 * 1000;
  private static readonly FIVE_HOUR_MAX_AGE_MS = 30 * 60 * 1000;
  // Pacing keeps its own 6-hour bound for long windows; only display uses the 1-hour live bound.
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

  /** Pacing view of one window: 'missing' when it lacks what pacing needs, else fresh/stale. */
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

  /** Display view: every recorded window is either live or stale with the reason it is stale. */
  assessWindow(window: UsageLimitWindow): UsageLimitWindowReport {
    const reason = this.staleReason(window);
    return { ...window, state: reason ? 'stale' : 'live', staleReason: reason };
  }

  /**
   * One provider's honest limit report. No recorded window is reported as
   * `not_reported`, never as null; windows that exist but are all stale make
   * the provider stale.
   */
  report(providerId: string, snapshot: UsageLimitSnapshot | null): UsageLimitReport {
    const windows = (snapshot?.windows ?? []).map((window) => this.assessWindow(window));
    if (!windows.length) {
      return { providerId, state: 'not_reported', staleReason: null, capturedAt: null, windows: [] };
    }
    const live = windows.some((window) => window.state === 'live');
    const newestStale = [...windows]
      .filter((window) => window.state === 'stale')
      .sort((left, right) => this.time(right.capturedAt) - this.time(left.capturedAt))[0];
    return {
      providerId,
      state: live ? 'live' : 'stale',
      staleReason: live ? null : newestStale?.staleReason ?? null,
      capturedAt: snapshot?.capturedAt || null,
      windows,
    };
  }

  private staleReason(window: UsageLimitWindow): UsageLimitStaleReason | null {
    const now = this.now().getTime();
    const capturedAt = this.time(window.capturedAt);
    if (!Number.isFinite(capturedAt)) return 'capture_time_unknown';
    if (capturedAt > now) return 'captured_in_future';
    const resetAt = this.time(window.resetsAt);
    if (Number.isFinite(resetAt) && resetAt <= now) return 'reset_passed';
    if (now - capturedAt > QuotaFreshness.LIVE_MAX_AGE_MS) return 'captured_over_1h';
    if (Number.isFinite(resetAt) && typeof window.windowMinutes === 'number' && window.windowMinutes > 0 &&
        capturedAt < resetAt - window.windowMinutes * 60 * 1000) {
      return 'captured_before_window';
    }
    return null;
  }

  private time(value: string | null | undefined): number {
    return value ? Date.parse(value) : Number.NaN;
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
