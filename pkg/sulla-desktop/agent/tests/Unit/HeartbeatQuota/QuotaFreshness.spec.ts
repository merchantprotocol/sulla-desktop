// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { UsageRecordCodec } from '../../../app/Services/ProviderUsage/UsageRecordCodec';
import { QuotaFreshness } from '../../../app/Services/ProviderUsage/QuotaFreshness';

describe('provider quota snapshot freshness', () => {
  // Story: Jonathon sees truthful, non-null Claude and Codex quota windows with capture freshness in budget/status
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C5
  // Catches: null Codex reset/window data, a Claude weekly window with unknown duration, or stale capture presented as live
  it('decodes provider resets and window durations and classifies captures per window', () => {
    const now = new Date('2026-12-23T12:00:00.000Z');
    const codec = new UsageRecordCodec(() => now);
    const codex = codec.window({ used_percent: 31, resets_in_seconds: 3600, capturedAt: now.toISOString(), source: 'estimated' }, 'secondary');
    const claude = codec.window({ utilization: 0.42, reset_time: '2026-12-28T12:00:00.000Z', capturedAt: now.toISOString() }, 'seven_day_sonnet');
    expect(codex).toMatchObject({ usedPercent: 31, resetsAt: '2026-12-23T13:00:00.000Z', windowMinutes: 10_080, capturedAt: now.toISOString(), source: 'estimated' });
    expect(claude).toMatchObject({ usedPercent: 42, windowMinutes: 10_080, capturedAt: now.toISOString(), source: 'live' });
    const freshness = new QuotaFreshness(() => now);
    expect(freshness.classify(claude!)).toBe('fresh');
    expect(freshness.classify({ ...claude!, capturedAt: '2026-12-23T05:59:59.000Z' })).toBe('stale');
  });
});
