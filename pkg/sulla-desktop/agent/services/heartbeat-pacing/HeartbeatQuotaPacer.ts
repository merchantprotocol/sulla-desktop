// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type HeartbeatPaceMode = 'pause' | 'hold' | 'slow' | 'accelerate' | 'steady';
export type QuotaDataState = 'fresh' | 'stale' | 'missing';
export type HeartbeatBudgetPace = 'spend' | 'steady' | 'conserve' | 'hard-conserve' | null;

export interface HeartbeatQuotaWindow {
  id: string;
  usedPercent: number;
  resetsAt: string | null;
  windowMinutes: number | null;
  capturedAt: string | null;
  source: 'live' | 'estimated';
}

export interface HeartbeatQuotaPaceInput {
  providerId: string | null;
  weeklyWindow: HeartbeatQuotaWindow | null;
  fiveHourWindow: HeartbeatQuotaWindow | null;
  dataState: QuotaDataState;
  baseIntervalMinutes: number;
  currentIntervalMinutes: number;
  currentWorkSize: number;
  budgetPace: HeartbeatBudgetPace;
  burnEstimatePercentPerWindow: number | null;
  pauseUntil: string | null;
}

export interface HeartbeatQuotaPaceDecision {
  providerId: string | null;
  mode: HeartbeatPaceMode;
  reason: string;
  intervalMinutes: number;
  workSize: number;
  usedPercent: number | null;
  fairSharePercent: number | null;
  projectedEndPercent: number | null;
  dataState: QuotaDataState;
  pauseUntil: string | null;
  quotaCapturedAt: string | null;
  nextDueAt: string;
  decidedAt: string;
}

/** Pure quota pacing decision engine. State is supplied by the caller. */
export class HeartbeatQuotaPacer {
  constructor(private readonly clock: () => number = Date.now) {}

  decide(input: HeartbeatQuotaPaceInput): HeartbeatQuotaPaceDecision {
    const nowMs = this.clock();
    const decidedAt = new Date(nowMs).toISOString();
    const intervalMinutes = Math.min(240, Math.max(5, input.baseIntervalMinutes));
    return {
      providerId: input.providerId,
      mode: 'steady',
      reason: input.dataState === 'fresh'
        ? 'Quota pacing controller initialized; steady interval until a usable burn estimate is available.'
        : input.dataState === 'stale'
          ? `Quota data stale since ${ input.weeklyWindow?.capturedAt ?? 'unknown' }; keeping a steady pace.`
          : `No usable quota data for ${ input.providerId ?? 'the heartbeat provider' }; keeping a steady pace.`,
      intervalMinutes,
      workSize: 1,
      usedPercent: input.weeklyWindow?.usedPercent ?? null,
      fairSharePercent: null,
      projectedEndPercent: null,
      dataState: input.dataState,
      pauseUntil: input.pauseUntil,
      quotaCapturedAt: input.weeklyWindow?.capturedAt ?? null,
      nextDueAt: new Date(nowMs + intervalMinutes * 60_000).toISOString(),
      decidedAt,
    };
  }
}
