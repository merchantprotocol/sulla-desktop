// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { HeartbeatQuotaPacer, type HeartbeatQuotaPaceSnapshot } from '../../../services/heartbeat-pacing/HeartbeatQuotaPacer';
import { canReachTarget, simulateQuotaWeek, type HumanUsageProfile, type PlantDecisionInput, type SimulatedWeekOptions } from '../../Support/HeartbeatQuota/SimulatedWeekPlant';

function run(profile: HumanUsageProfile, extras: Partial<SimulatedWeekOptions> = {}) {
  let nowMs = 0;
  let burn: number | null = null;
  let previousSnapshot: HeartbeatQuotaPaceSnapshot | null = null;
  let pauseUntil: string | null = null;
  let holdUntil: string | null = null;
  const pacer = new HeartbeatQuotaPacer(() => nowMs);
  const options: SimulatedWeekOptions = {
    seed: profile === 'light' ? 11 : profile === 'heavy' ? 22 : 33,
    profile,
    ...extras,
    decide(input: PlantDecisionInput) {
      nowMs = input.now.getTime();
      const snapshot = input.snapshot;
      const age = snapshot ? nowMs - Date.parse(snapshot.capturedAt) : Infinity;
      const dataState = !snapshot ? 'missing' : age > 6 * 3_600_000 ? 'stale' : 'fresh';
      const decision = pacer.decide({
        providerId: 'codex', dataState, baseIntervalMinutes: 30,
        currentIntervalMinutes: input.lastDecision.intervalMinutes,
        currentWorkSize: input.lastDecision.workSize, budgetPace: 'steady',
        previousBurnEstimate: burn, previousSnapshot, pauseUntil, holdUntil,
        lastRunStartedAtMs: nowMs,
        weeklyWindow: snapshot ? { id: 'secondary', usedPercent: snapshot.usedPct, resetsAt: snapshot.resetsAt, windowMinutes: snapshot.windowMinutes, capturedAt: snapshot.capturedAt, source: snapshot.source } : null,
        fiveHourWindow: snapshot ? { id: 'primary', usedPercent: Math.min(snapshot.usedPct, 70), resetsAt: new Date(nowMs + 5 * 3_600_000).toISOString(), windowMinutes: 300, capturedAt: snapshot.capturedAt, source: snapshot.source } : null,
      });
      burn = decision.burnEstimate;
      pauseUntil = decision.pauseUntil;
      holdUntil = decision.holdUntil;
      if (snapshot && dataState === 'fresh') previousSnapshot = { usedPercent: snapshot.usedPct, resetsAt: snapshot.resetsAt, windowMinutes: snapshot.windowMinutes, capturedAt: snapshot.capturedAt };
      return { mode: decision.mode, intervalMinutes: decision.intervalMinutes, workSize: decision.workSize };
    },
  };
  return { options, result: simulateQuotaWeek(options) };
}

describe('Heartbeat quota pacing simulated week', () => {
  // Story: Jonathon's always-running Heartbeat lands weekly usage in the 85–95% band under realistic human use without exceeding the quota guard
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C6
  // Catches: the controller stranding quota or overspending under light, heavy, or late-burst human usage
  it.each(['light', 'heavy', 'bursty'] as const)('lands a reachable %s-human week at 85–95%% and never exceeds 95%%', (profile) => {
    const { options, result } = run(profile);
    expect(canReachTarget(options)).toBe(true);
    expect(result.finalUsedPct).toBeGreaterThanOrEqual(85);
    expect(result.finalUsedPct).toBeLessThanOrEqual(95);
    expect(result.maximumUsedPct).toBeLessThanOrEqual(95);
  });

  // Story: Jonathon's weekly quota controller stays safe through delayed telemetry and provider reset changes
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C4 and C6
  // Catches: stale data being treated as unlimited or burn history from an old window corrupting the new week
  it.each([
    ['36-hour stale gap', { staleGap: { startsAtHour: 48, durationHours: 36 } }],
    ['mid-week reset', { midWeekReset: { atHour: 84, usedAfterResetPct: 10 } }],
  ] as const)('%s remains within the safe landing band when physically reachable', (_name, extras) => {
    const { options, result } = run('light', extras);
    expect(canReachTarget(options)).toBe(true);
    expect(result.finalUsedPct).toBeGreaterThanOrEqual(85);
    expect(result.maximumUsedPct).toBeLessThanOrEqual(95);
  });

  // Story: Jonathon's Heartbeat consumes no more provider quota after only 5% remains with more than a day before reset
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C3 and C6
  // Catches: scheduled or early wakes bypassing the low-quota pause
  it('pauses scheduled and early wakes in the low-quota plant case', () => {
    const result = run('light', { initialUsedPct: 95, costRangePct: [0.1, 0.1] }).result;
    expect(result.heartbeatRuns).toBe(0);
    expect(result.pausedEarlyWakeCount).toBeGreaterThan(0);
    expect(result.decisions.every(decision => decision.mode === 'pause')).toBe(true);
  });
});
