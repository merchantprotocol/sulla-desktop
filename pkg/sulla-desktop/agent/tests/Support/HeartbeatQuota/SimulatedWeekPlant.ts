// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Deterministic plant for Epic C's weekly quota controller acceptance test. */
export type HumanUsageProfile = 'light' | 'heavy' | 'bursty';

export interface PlantSnapshot {
  usedPct: number;
  resetsAt: string;
  windowMinutes: number;
  capturedAt: string;
  source: 'live' | 'estimated';
}

export interface PlantDecision {
  mode: 'pause' | 'hold' | 'slow' | 'accelerate' | 'steady' | 'stale';
  intervalMinutes: number;
  workSize: number;
}

export interface PlantDecisionInput {
  now: Date;
  snapshot: PlantSnapshot | null;
  lastDecision: PlantDecision;
}

export interface SimulatedWeekOptions {
  seed: number;
  profile: HumanUsageProfile;
  decide: (input: PlantDecisionInput) => PlantDecision;
  initialUsedPct?: number;
  staleGap?: { startsAtHour: number; durationHours: number };
  midWeekReset?: { atHour: number; usedAfterResetPct: number };
  costRangePct?: readonly [number, number];
  initialResetInHours?: number;
  simulationHours?: number;
}

export interface SimulatedWeekResult {
  finalUsedPct: number;
  maximumUsedPct: number;
  heartbeatRuns: number;
  decisions: Array<PlantDecision & { at: string; usedPct: number; dataState: 'fresh' | 'stale' }>;
  pausedEarlyWakeCount: number;
  resetCount: number;
}

const WEEK_MINUTES = 7 * 24 * 60;
const FIVE_MINUTES = 5;

/** Mulberry32: stable across Node versions and sufficient for a synthetic plant. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4_294_967_296;
  };
}

function humanUsageAtMinute(profile: HumanUsageProfile, minute: number): number {
  // Profile totals are exactly 10%, 60%, and 40% before 1% provider quantization.
  if (profile === 'light') return 10 / WEEK_MINUTES;
  if (profile === 'heavy') return 60 / WEEK_MINUTES;

  // Two 12-hour bursts, including one in the final 24 hours, total 40%.
  const firstBurst = minute >= 48 * 60 && minute < 60 * 60;
  const finalBurst = minute >= 6 * 24 * 60 && minute < (6 * 24 + 12) * 60;
  return firstBurst || finalBurst ? 20 / (12 * 60) : 0;
}

function quantize(percent: number): number {
  return Math.max(0, Math.min(100, Math.floor(percent)));
}

/**
 * Simulates provider observations rather than controller internals: per-run
 * cost is c*workSize%, usage is integer-quantized, and a fresh snapshot only
 * arrives after a run. Early wakes occur hourly so pause latching is exercised.
 */
export function simulateQuotaWeek(options: SimulatedWeekOptions): SimulatedWeekResult {
  const random = seededRandom(options.seed);
  const [minimumCost, maximumCost] = options.costRangePct ?? [0.1, 0.6];
  let rawUsed = options.initialUsedPct ?? 0;
  let observedUsed = quantize(rawUsed);
  let resetAtMinute = options.initialResetInHours === undefined ? WEEK_MINUTES : options.initialResetInHours * 60;
  let nextRunAtMinute = 0;
  let capturedAtMinute = 0;
  let lastDecision: PlantDecision = { mode: 'steady', intervalMinutes: 30, workSize: 1 };
  let maximumUsedPct = observedUsed;
  let heartbeatRuns = 0;
  let pausedEarlyWakeCount = 0;
  let resetCount = 0;
  const decisions: SimulatedWeekResult['decisions'] = [];
  const simulationEndMinute = options.simulationHours !== undefined
    ? options.simulationHours * 60
    : options.midWeekReset
      ? options.midWeekReset.atHour * 60 + WEEK_MINUTES
      : WEEK_MINUTES;

  for (let minute = 0; minute < simulationEndMinute; minute += FIVE_MINUTES) {
    rawUsed += humanUsageAtMinute(options.profile, minute % WEEK_MINUTES) * FIVE_MINUTES;

    const reset = options.midWeekReset;
    if (reset && minute === reset.atHour * 60) {
      rawUsed = reset.usedAfterResetPct;
      observedUsed = quantize(rawUsed);
      capturedAtMinute = minute;
      resetAtMinute = minute + WEEK_MINUTES;
      resetCount += 1;
    }

    const earlyWake = minute > 0 && minute % 60 === 0;
    if (minute < nextRunAtMinute && !earlyWake) continue;

    const gap = options.staleGap;
    const inStaleGap = Boolean(gap && minute >= gap.startsAtHour * 60 && minute < (gap.startsAtHour + gap.durationHours) * 60);
    const now = new Date(Date.UTC(2026, 11, 14) + minute * 60_000);
    const snapshot = inStaleGap ? {
      usedPct: observedUsed,
      resetsAt: new Date(Date.UTC(2026, 11, 14) + resetAtMinute * 60_000).toISOString(),
      windowMinutes: WEEK_MINUTES,
      capturedAt: new Date(Date.UTC(2026, 11, 14) + capturedAtMinute * 60_000).toISOString(),
      source: 'live' as const,
    } : {
      usedPct: observedUsed,
      resetsAt: new Date(Date.UTC(2026, 11, 14) + resetAtMinute * 60_000).toISOString(),
      windowMinutes: WEEK_MINUTES,
      capturedAt: new Date(Date.UTC(2026, 11, 14) + capturedAtMinute * 60_000).toISOString(),
      source: 'live' as const,
    };

    const decision = options.decide({ now, snapshot, lastDecision });
    const snapshotAgeMinutes = minute - capturedAtMinute;
    decisions.push({ ...decision, at: now.toISOString(), usedPct: observedUsed, dataState: inStaleGap && snapshotAgeMinutes > 6 * 60 ? 'stale' : 'fresh' });
    lastDecision = decision;

    if (decision.mode === 'pause' || decision.mode === 'hold') {
      if (earlyWake) pausedEarlyWakeCount += 1;
      nextRunAtMinute = minute + Math.max(FIVE_MINUTES, decision.intervalMinutes);
      continue;
    }

    const cost = minimumCost + random() * (maximumCost - minimumCost);
    rawUsed = Math.min(100, rawUsed + cost * Math.max(1, Math.min(4, decision.workSize)));
    heartbeatRuns += 1;
    // Capture lag: the controller saw the pre-run snapshot; only the next decision sees this value.
    observedUsed = quantize(rawUsed);
    if (!inStaleGap) capturedAtMinute = minute;
    maximumUsedPct = Math.max(maximumUsedPct, observedUsed);
    nextRunAtMinute = minute + Math.max(FIVE_MINUTES, decision.intervalMinutes);
  }

  return { finalUsedPct: observedUsed, maximumUsedPct, heartbeatRuns, decisions, pausedEarlyWakeCount, resetCount };
}

/** Physical reachability bound used by C6: N=4 and minimum interval=5 minutes. */
export function canReachTarget(options: Pick<SimulatedWeekOptions, 'initialUsedPct' | 'costRangePct'>, targetPct = 85): boolean {
  const minimumCost = (options.costRangePct ?? [0.1, 0.6])[0];
  const maximumHeartbeatBurn = (WEEK_MINUTES / FIVE_MINUTES) * 4 * minimumCost;
  return (options.initialUsedPct ?? 0) + maximumHeartbeatBurn >= targetPct;
}
