// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { HeartbeatQuotaPacer, type HeartbeatQuotaPaceInput } from '../../../services/heartbeat-pacing/HeartbeatQuotaPacer';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const iso = (offsetHours: number) => new Date(NOW + offsetHours * 3_600_000).toISOString();
const isoSeconds = (offsetSeconds: number) => new Date(NOW + offsetSeconds * 1000).toISOString();

function input(overrides: Partial<HeartbeatQuotaPaceInput> = {}): HeartbeatQuotaPaceInput {
  return {
    providerId: 'claude-code', dataState: 'fresh', baseIntervalMinutes: 30,
    currentIntervalMinutes: 30, currentWorkSize: 1, budgetPace: 'steady',
    previousBurnEstimate: null, previousSnapshot: null, pauseUntil: null, holdUntil: null,
    lastRunStartedAtMs: NOW,
    weeklyWindow: { id: 'seven_day', usedPercent: 20, resetsAt: iso(84), windowMinutes: 10_080, capturedAt: iso(0), source: 'live' },
    fiveHourWindow: { id: 'five_hour', usedPercent: 10, resetsAt: iso(4), windowMinutes: 300, capturedAt: iso(0), source: 'live' },
    ...overrides,
  };
}

describe('Heartbeat A4: pacer guards on the 5-hour window', () => {
  // Story: The pacer speeds up only on a fresh 5-hour reading; a stale one never makes the heartbeat go faster.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3 (#4582)
  // Catches: the heartbeat accelerating on a 5-hour reading that is hours old.
  it('accelerates on a fresh 5-hour reading and holds steady on a stale one', () => {
    const pacer = new HeartbeatQuotaPacer(() => NOW);
    expect(pacer.decide(input({ fiveHourWindow: { ...input().fiveHourWindow!, capturedAt: isoSeconds(-31) } })).mode).toBe('accelerate');
    const stale = pacer.decide(input({ fiveHourWindow: { ...input().fiveHourWindow!, capturedAt: iso(-1) } }));
    expect(stale.mode).not.toBe('accelerate');
    expect(stale.workSize).toBe(1);
  });

  // Story: With only a 5-hour reading at 90% or more, the heartbeat holds until that window resets instead of running on.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3 (#4582)
  // Catches: a 5-hour-only reading near its limit being ignored because no weekly reading exists.
  it.each(['missing', 'stale'] as const)('holds until resetsAt for a 90%%+ 5-hour-only reading (%s)', (dataState) => {
    const resetsAt = iso(2);
    const decision = new HeartbeatQuotaPacer(() => NOW).decide(input({
      dataState, weeklyWindow: null,
      fiveHourWindow: { id: 'five_hour', usedPercent: 92, resetsAt, windowMinutes: 300, capturedAt: iso(-1), source: 'live' },
    }));
    expect(decision.mode).toBe('hold');
    expect(decision.holdUntil).toBe(resetsAt);
  });

  // Story: A 5-hour-only reading below 90% does not stall the heartbeat.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3 (#4582)
  // Catches: the 90% guard holding on any 5-hour-only reading.
  it('does not hold for a 5-hour-only reading below 90%', () => {
    const decision = new HeartbeatQuotaPacer(() => NOW).decide(input({
      dataState: 'missing', weeklyWindow: null,
      fiveHourWindow: { id: 'five_hour', usedPercent: 50, resetsAt: iso(2), windowMinutes: 300, capturedAt: iso(-1), source: 'live' },
    }));
    expect(decision.mode).not.toBe('hold');
    expect(decision.mode).not.toBe('pause');
  });
});
