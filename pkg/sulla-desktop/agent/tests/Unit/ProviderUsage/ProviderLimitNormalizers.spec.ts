// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ClaudeLimitNormalizer, CodexLimitNormalizer, ProviderLimitNormalizerRegistry } from '../../../app/Services/ProviderUsage/ProviderLimitNormalizers';
import { UsageRecordCodec } from '../../../app/Services/ProviderUsage/UsageRecordCodec';

describe('ProviderLimitNormalizerRegistry', () => {
  it('routes provider payloads to their shape strategy without cross-normalizing', () => {
    // risk: one provider's quota payload is attributed to another provider
    const codec = new UsageRecordCodec(); const now = () => new Date('2026-11-04T06:00:00Z');
    const registry = new ProviderLimitNormalizerRegistry([new ClaudeLimitNormalizer(codec, now), new CodexLimitNormalizer(codec, now)]);
    expect(registry.normalize('claude-code', { rate_limit: { weekly: { used: 0.5 } } })?.windows[0].usedPercent).toBe(50);
    expect(registry.normalize('codex', { rate_limits: { primary: { used_percent: 12 } } })?.windows[0].usedPercent).toBe(12);
    expect(registry.normalize('unknown', {})).toBeNull();
  });
  it('captures Codex token_count limits from the item event envelope with 5-hour and weekly labels', () => {
    // risk: provider quota pacing is unavailable or misreads weekly as session usage
    const codec = new UsageRecordCodec(); const now = () => new Date('2026-11-04T06:00:00Z');
    const registry = new ProviderLimitNormalizerRegistry([new CodexLimitNormalizer(codec, now)]);
    const result = registry.normalize('codex', { type: 'item.completed', item: { type: 'token_count', info: { rate_limits: {
      primary: { used_percent: 42, reset_at: '2026-11-04T11:00:00Z' },
      secondary: { used_percent: 18, reset_at: '2026-11-11T06:00:00Z' },
    } } } });
    expect(result?.windows.map(window => [window.label, window.usedPercent])).toEqual([['5-hour', 42], ['Weekly', 18]]);
  });
  // Story: Jonathon sees Claude Code 2.1 live quota when the stream nests usage in rate_limit_info.unifiedWindows.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5
  // Catches: live Claude quota disappearing and Heartbeat pacing from stale or missing data.
  it('normalizes Claude Code 2.1 unifiedWindows rate-limit events', () => {
    const now = () => new Date('2026-12-23T20:00:00.000Z');
    const normalizer = new ClaudeLimitNormalizer(new UsageRecordCodec(), now);
    expect(normalizer.normalize({
      type: 'rate_limit_event',
      rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.64, resetsAt: '2026-12-28T23:37:26.000Z' } } },
    })).toEqual({ providerId: 'claude-code', capturedAt: now().toISOString(), windows: [{
      id: 'seven_day', label: 'Weekly', usedPercent: 64, resetsAt: '2026-12-28T23:37:26.000Z',
      windowMinutes: 10_080, capturedAt: now().toISOString(), source: 'live',
    }] });
  });

  // Story: Jonathon keeps every Codex quota window when a duration-less secondary follows the weekly primary.
  // Asked: 2026-12-23 · Source: A3 coding-manager scope add after PR #4514
  // Catches: the secondary window replacing the weekly primary because both normalize to the same id.
  it('preserves distinct Codex windows when only the primary carries a duration', () => {
    const now = () => new Date('2026-12-23T20:00:00.000Z');
    const normalizer = new CodexLimitNormalizer(new UsageRecordCodec(), now);
    const result = normalizer.normalize({ rate_limits: {
      primary: { used_percent: 31, window_minutes: 10_080 },
      secondary: { used_percent: 7 },
    } });
    expect(result?.windows.map(window => ({ id: window.id, windowMinutes: window.windowMinutes, usedPercent: window.usedPercent }))).toEqual([
      // Duration, not payload position, owns the id: the weekly window is the stable 'secondary' slot.
      { id: 'secondary', windowMinutes: 10_080, usedPercent: 31 },
      { id: 'primary', windowMinutes: 300, usedPercent: 7 },
    ]);
  });

  // Story: Jonathon sees Codex weekly quota from both rollout and app-server payloads so Heartbeat can pace live usage.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5
  // Catches: primary/secondary position being mistaken for duration or epoch reset timestamps being dropped.
  it('normalizes the recorded Codex rollout and app-server quota shapes', () => {
    const now = () => new Date('2026-12-23T20:00:00.000Z');
    const normalizer = new CodexLimitNormalizer(new UsageRecordCodec(), now);
    const weekly = { id: 'secondary', label: 'Weekly', usedPercent: 64, windowMinutes: 10_080,
      resetsAt: '2026-12-28T23:37:26.000Z', capturedAt: now().toISOString(), source: 'live' };
    expect(normalizer.normalize({ type: 'event_msg', payload: { type: 'token_count', info: { rate_limits: {
      limit_id: 'codex', primary: { used_percent: 64, window_minutes: 10_080, resets_at: 1798501046 }, secondary: null,
    } } } })?.windows).toEqual([weekly]);
    expect(normalizer.normalize({ result: { rateLimitsByLimitId: { codex: {
      primary: { used_percent: 12, window_duration_mins: 300, resets_at: '2026-12-23T22:00:00.000Z' },
      secondary: { used_percent: 64, window_duration_mins: 10_080, resets_at: 1798501046 },
    } } } })?.windows).toEqual([
      { id: 'primary', label: '5-hour', usedPercent: 12, windowMinutes: 300, resetsAt: '2026-12-23T22:00:00.000Z', capturedAt: now().toISOString(), source: 'live' },
      weekly,
    ]);
  });

});
