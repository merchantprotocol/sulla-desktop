// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { HeartbeatQuotaPacer, type HeartbeatQuotaPaceInput } from '../../../services/heartbeat-pacing/HeartbeatQuotaPacer';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const iso = (offsetHours: number) => new Date(NOW + offsetHours * 3_600_000).toISOString();
function input(overrides: Partial<HeartbeatQuotaPaceInput> = {}): HeartbeatQuotaPaceInput {
  return {
    providerId: 'codex', dataState: 'fresh', baseIntervalMinutes: 30,
    currentIntervalMinutes: 30, currentWorkSize: 1, budgetPace: 'steady',
    previousBurnEstimate: null, previousSnapshot: null, pauseUntil: null, holdUntil: null,
    lastRunStartedAtMs: NOW,
    weeklyWindow: { id: 'secondary', usedPercent: 20, resetsAt: iso(84), windowMinutes: 10_080, capturedAt: iso(0), source: 'live' },
    fiveHourWindow: { id: 'primary', usedPercent: 10, resetsAt: iso(4), windowMinutes: 300, capturedAt: iso(0), source: 'live' },
    ...overrides,
  };
}

describe('Heartbeat weekly-quota pacer', () => {
  // Story: Jonathon's Heartbeat changes demand in the right direction and records why so quota is neither stranded nor exhausted early
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C2
  // Catches: under-share usage slowing down, over-share usage speeding up, or an opaque audit reason
  it('accelerates below fair share and slows or holds above fair share with numeric reasons', () => {
    const pacer = new HeartbeatQuotaPacer(() => NOW);
    const below = pacer.decide(input());
    const above = pacer.decide(input({ weeklyWindow: { ...input().weeklyWindow!, usedPercent: 75 } }));
    expect(below.mode).toBe('accelerate');
    expect(below.workSize / below.intervalMinutes).toBeGreaterThan(1 / 30);
    expect(['slow', 'hold']).toContain(above.mode);
    expect(above.workSize / above.intervalMinutes).toBeLessThanOrEqual(1 / 30);
    expect(below.reason).toMatch(/Used .* fair .* projected .* target/i);
  });

  // Story: Jonathon's Heartbeat preserves the last 5% when reset is more than a day away, including while telemetry goes stale
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C3
  // Catches: an early wake consuming quota after a pause or stale data unlatching the pause
  it('latches a low-quota pause through stale data until the weekly reset', () => {
    const pacer = new HeartbeatQuotaPacer(() => NOW);
    const paused = pacer.decide(input({ weeklyWindow: { ...input().weeklyWindow!, usedPercent: 96 } }));
    expect(paused.mode).toBe('pause');
    const stale = pacer.decide(input({ dataState: 'stale', pauseUntil: paused.pauseUntil, previousSnapshot: { usedPercent: 96, resetsAt: input().weeklyWindow!.resetsAt!, windowMinutes: 10_080, capturedAt: iso(-8) }, weeklyWindow: { ...input().weeklyWindow!, usedPercent: 96, capturedAt: iso(-8) }, fiveHourWindow: { ...input().fiveHourWindow!, capturedAt: iso(-8) } }));
    expect(stale.mode).toBe('pause');
    expect(stale.nextDueAt).toBe(new Date(Date.parse(paused.pauseUntil!) + 60_000).toISOString());
  });

  // Story: Jonathon's Heartbeat treats missing or stale quota as constrained, never unlimited
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C4 and manager fix
  // Catches: stale telemetry accelerating work or an expired hold being rolled forward forever
  it('uses steady work size one for missing/stale data after an expired hold, while an active hold remains honoured', () => {
    const activeUntil = iso(1);
    const active = new HeartbeatQuotaPacer(() => NOW).decide(input({ dataState: 'stale', holdUntil: activeUntil }));
    expect(active.mode).toBe('hold');
    const expired = new HeartbeatQuotaPacer(() => NOW).decide(input({ dataState: 'stale', holdUntil: iso(-1), currentIntervalMinutes: 10 }));
    expect(expired).toMatchObject({ mode: 'steady', workSize: 1, intervalMinutes: 30, holdUntil: null });
    expect(expired.reason).toMatch(/stale/i);
    const missing = new HeartbeatQuotaPacer(() => NOW).decide(input({ dataState: 'missing', weeklyWindow: null, fiveHourWindow: null }));
    expect(missing).toMatchObject({ mode: 'steady', workSize: 1, dataState: 'missing' });
    expect(missing.reason).toMatch(/No usable quota data/i);
  });
});
