// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights T2: a quota window is only shown as live when it really is.
import { describe, expect, it } from 'vitest';

import { CodexRateLimitHeaders } from '../../../app/Services/ProviderUsage/CodexRateLimitHeaders';
import { QuotaFreshness } from '../../../app/Services/ProviderUsage/QuotaFreshness';

const NOW = new Date('2026-12-23T12:00:00.000Z');
const freshness = new QuotaFreshness(() => NOW);
const iso = (minutesFromNow: number) => new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString();
const window = (capturedMinutesAgo: number, resetsInMinutes: number, windowMinutes = 300) => ({
  id: 'w', label: 'window', usedPercent: 40, windowMinutes, resetsAt: iso(resetsInMinutes), capturedAt: iso(-capturedMinutesAgo), source: 'live' as const,
});

describe('limit windows are never shown as live when they are not', () => {
  // Story: a limit window past its reset time, or captured over an hour ago, is marked stale and never shown as live
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T2
  // Catches: an old quota percentage presented as the current one
  it('is live for a recent window and stale for one past its reset or over 1h old', () => {
    expect(freshness.assess(window(5, 120))).toMatchObject({ state: 'live', staleReason: null });
    expect(freshness.assess(window(5, -1))).toMatchObject({ state: 'stale', staleReason: 'reset_passed' });
    expect(freshness.assess(window(61, 120))).toMatchObject({ state: 'stale', staleReason: 'captured_over_1h' });
    // a long window captured 3 hours ago is fine for pacing (6h) but must not be shown as live
    expect(freshness.assess(window(180, 6000, 10_080)).state).toBe('stale');
  });

  // Story: Codex shows its quota window when the CLI emits one, else an explicit "not reported"
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T2
  // Catches: a Codex with no snapshot shown as null/blank/zero percent or as live
  it('reports not_reported when there is no snapshot, and live when a fresh window exists', () => {
    expect(freshness.report('codex', null)).toMatchObject({ providerId: 'codex', state: 'not_reported', windows: [] });
    expect(freshness.report('codex', { windows: [] } as never).state).toBe('not_reported');
    const fresh = freshness.report('codex', { capturedAt: iso(-5), windows: [window(5, 120)] } as never);
    expect(fresh.state).toBe('live');
    const old = freshness.report('codex', { capturedAt: iso(-90), windows: [window(90, 120)] } as never);
    expect(old).toMatchObject({ state: 'stale', staleReason: 'captured_over_1h' });
  });

  // Story: heartbeat pacing keeps its own (looser) bounds while display uses the 1h rule
  // Asked: 2026-12-22 · Source: Epic C Feature Brief C5 (pacing), token-insights T2 (display)
  // Catches: the 1h display rule leaking into pacing, or pacing's 6h rule leaking into display
  it('keeps pacing fresh for a 3h-old weekly window that display calls stale', () => {
    const weekly = window(180, 6000, 10_080);
    expect(freshness.classify(weekly)).toBe('fresh');
    expect(freshness.assess(weekly).state).toBe('stale');
  });
});

describe('Codex rate limit headers', () => {
  const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name] ?? null });

  // Story: Codex shows its quota window when the CLI/backend emits one
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T2
  // Catches: x-codex-* headers ignored so Codex permanently says "not reported"
  it('turns the x-codex primary and secondary headers into a rate_limits event', () => {
    const event = new CodexRateLimitHeaders().toEvent(headers({
      'x-codex-primary-used-percent': '37.5', 'x-codex-primary-window-minutes': '300', 'x-codex-primary-reset-after-seconds': '1800',
      'x-codex-secondary-used-percent': '12', 'x-codex-secondary-window-minutes': '10080', 'x-codex-secondary-reset-at': '1766600000',
    }));
    expect(event).toEqual({ rate_limits: {
      primary: { used_percent: 37.5, window_minutes: 300, resets_in_seconds: 1800 },
      secondary: { used_percent: 12, window_minutes: 10_080, resets_at: 1_766_600_000 },
    } });
  });

  // Story: no Codex limit headers means no snapshot, never an invented 0%
  // Asked: 2026-12-23 · Source: token-insights ACCEPTANCE T2
  // Catches: a missing or junk header producing a fake window
  it('returns null without usable headers', () => {
    expect(new CodexRateLimitHeaders().toEvent(headers({}))).toBeNull();
    expect(new CodexRateLimitHeaders().toEvent(headers({ 'x-codex-primary-used-percent': 'abc' }))).toBeNull();
  });
});
