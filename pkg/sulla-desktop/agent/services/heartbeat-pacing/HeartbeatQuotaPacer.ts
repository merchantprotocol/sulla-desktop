// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { QuotaFreshness } from '../../app/Services/ProviderUsage/QuotaFreshness';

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

export interface HeartbeatQuotaPaceSnapshot {
  usedPercent: number;
  resetsAt: string;
  windowMinutes: number;
  capturedAt: string;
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
  previousBurnEstimate: number | null;
  previousSnapshot: HeartbeatQuotaPaceSnapshot | null;
  pauseUntil: string | null;
  holdUntil: string | null;
  lastRunStartedAtMs: number | null;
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
  holdUntil: string | null;
  quotaCapturedAt: string | null;
  burnEstimate: number | null;
  /** Snapshot to retain as the burn-rate anchor; may lag the latest readout. */
  nextSnapshot: HeartbeatQuotaPaceSnapshot | null;
  nextDueAt: string;
  decidedAt: string;
}

/** Pure feedback controller. All runtime state and the clock are supplied by callers. */
export class HeartbeatQuotaPacer {
  private static readonly forecastHoldSafetyMargin = 0.01;
  private static readonly lateWindowFraction = 1 / 14;

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly freshness: QuotaFreshness = new QuotaFreshness(() => new Date(clock())),
  ) {}

  decide(input: HeartbeatQuotaPaceInput): HeartbeatQuotaPaceDecision {
    const nowMs = this.clock();
    const decidedAt = this.iso(nowMs);
    const baseInterval = this.clamp(this.number(input.baseIntervalMinutes, 15), 1, 240);
    const currentInterval = this.clamp(this.number(input.currentIntervalMinutes, baseInterval), 1, 240);
    const currentWorkSize = Math.round(this.clamp(this.number(input.currentWorkSize, 1), 1, 4));
    const weekly = input.weeklyWindow;
    const fiveHour = input.fiveHourWindow;
    // input.dataState comes from QuotaFreshness.assess, the same rule budget/status
    // reports. A fresh weekly reading paces on its own; the 5-hour window is only
    // an extra guard (Claude Code often reports just the binding window).
    const dataState: QuotaDataState = input.dataState;
    // A 5-hour reading still inside its window is a lower bound on current usage.
    const currentFiveHour = fiveHour && this.usableWindow(fiveHour) && Date.parse(fiveHour.resetsAt!) > nowMs ? fiveHour : null;

    if (dataState !== 'fresh' || !weekly || !this.usableWindow(weekly)) {
      const pauseUntil = this.futureIso(input.pauseUntil, nowMs);
      const pauseMatchesWindow = !weekly?.resetsAt || !input.previousSnapshot || input.previousSnapshot.resetsAt === weekly.resetsAt;
      if (pauseUntil && pauseMatchesWindow) return this.blocked(input, nowMs, decidedAt, 'pause', pauseUntil, pauseUntil, currentInterval, weekly?.usedPercent ?? null, dataState);
      // A hold is honoured through stale data only until its own end time.
      // Rolling an expired hold forward would stall the heartbeat until the
      // human happens to refresh the CLI quota; steady at work size 1 instead.
      const holdUntil = this.futureIso(input.holdUntil, nowMs);
      if (holdUntil) return this.blocked(input, nowMs, decidedAt, 'hold', holdUntil, null, currentInterval, weekly?.usedPercent ?? null, dataState);

      // Within the same weekly reset window, quota usage cannot go down. A
      // stale sample is therefore still a safe lower bound after a hold ends.
      // Do not carry it across a reset: the old window no longer says anything
      // about usage in the new one.
      const staleWeeklyReset = weekly?.resetsAt ? Date.parse(weekly.resetsAt) : Number.NaN;
      // A weekly reset still ahead of now proves the reading belongs to the
      // current window, so no saved anchor or 5-hour reading is required.
      const sameLiveWeeklyWindow = dataState === 'stale' && !!weekly && staleWeeklyReset > nowMs;
      if (sameLiveWeeklyWindow && weekly) {
        const staleWeeklyUsed = this.clamp(weekly.usedPercent, 0, 100);
        const staleFiveHourUsed = fiveHour ? this.clamp(fiveHour.usedPercent, 0, 100) : null;
        const staleWeeklyNote = `Stale weekly reading ${ this.percent(staleWeeklyUsed) }% (captured ${ weekly.capturedAt }); ` +
          (fiveHour && staleFiveHourUsed !== null ? `stale 5-hour reading ${ this.percent(staleFiveHourUsed) }% (captured ${ fiveHour.capturedAt })` : 'no 5-hour reading');
        const weeklyUsedAtLeastTarget = staleWeeklyUsed >= this.target(input.budgetPace) * 100;
        const weeklyRunReserveAtGuard = staleWeeklyUsed + 2.4 >= 95;

        if (staleWeeklyUsed >= 95 && staleWeeklyReset - nowMs > 24 * 60 * 60 * 1000) {
          const pauseUntil = this.iso(staleWeeklyReset);
          return this.makeDecision(input, nowMs, decidedAt, 'pause',
            `${ staleWeeklyNote }; weekly quota is at least 95% with more than 24h to reset, so pause until ${ pauseUntil }.`,
            currentInterval, 1, staleWeeklyUsed, null, null, 'stale', pauseUntil, null, weekly.capturedAt,
            input.previousBurnEstimate, this.iso(staleWeeklyReset + 60_000), input.previousSnapshot);
        }

        const staleFiveHourReset = fiveHour?.resetsAt ? Date.parse(fiveHour.resetsAt) : Number.NaN;
        if (staleFiveHourUsed !== null && staleFiveHourUsed >= 90 && staleFiveHourReset > nowMs) {
          const staleFiveHourHoldUntil = this.iso(staleFiveHourReset);
          return this.makeDecision(input, nowMs, decidedAt, 'hold',
            `${ staleWeeklyNote }; the stale 5-hour reading meets the 90% guard, so hold until its reset at ${ staleFiveHourHoldUntil }.`,
            currentInterval, 1, staleWeeklyUsed, null, null, 'stale', null, staleFiveHourHoldUntil, weekly.capturedAt,
            input.previousBurnEstimate, staleFiveHourHoldUntil, input.previousSnapshot);
        }

        if (weeklyUsedAtLeastTarget || weeklyRunReserveAtGuard) {
          const nextReview = nowMs + 60 * 60 * 1000;
          const reviewHoldUntil = this.iso(Number.isFinite(staleFiveHourReset) && staleFiveHourReset > nowMs
            ? Math.min(staleFiveHourReset, nextReview)
            : nextReview);
          return this.makeDecision(input, nowMs, decidedAt, 'hold',
            `${ staleWeeklyNote }; weekly usage is ${ this.percent(staleWeeklyUsed) }% versus the ${ this.percent(this.target(input.budgetPace) * 100) }% target` +
            `${ weeklyRunReserveAtGuard ? ` and a 2.4-point run reserve reaches ${ this.percent(staleWeeklyUsed + 2.4) }%` : '' }; hold until the next review at ${ reviewHoldUntil }.`,
            currentInterval, 1, staleWeeklyUsed, null, null, 'stale', null, reviewHoldUntil, weekly.capturedAt,
            input.previousBurnEstimate, reviewHoldUntil, input.previousSnapshot);
        }

        const intervalMinutes = Math.max(baseInterval, currentInterval);
        const estimatedWindows = [weekly, fiveHour].filter(window => window?.source === 'estimated').map(window => window?.id).join(', ');
        const sourceNote = estimatedWindows ? ` Estimated quota source: ${ estimatedWindows }.` : '';
        return this.makeDecision(input, nowMs, decidedAt, 'steady',
          `${ staleWeeklyNote }; stale readings are below the pause and hold guards; steady pace at ${ intervalMinutes }m, work size 1.${ sourceNote }`,
          intervalMinutes, 1, staleWeeklyUsed, null, null, 'stale', null, null, weekly.capturedAt,
          input.previousBurnEstimate, undefined, input.previousSnapshot);
      }

      // No usable weekly reading (often 5-hour only): a 5-hour reading still
      // inside its window is a lower bound, so the 90% guard still holds.
      const guardFiveHourUsed = currentFiveHour ? this.clamp(currentFiveHour.usedPercent, 0, 100) : null;
      if (currentFiveHour && guardFiveHourUsed !== null && guardFiveHourUsed >= 90) {
        const guardHoldUntil = this.iso(Date.parse(currentFiveHour.resetsAt!));
        return this.makeDecision(input, nowMs, decidedAt, 'hold',
          `No usable weekly quota reading; 5-hour quota is ${ this.percent(guardFiveHourUsed) }% used (90% guard); hold until ${ guardHoldUntil }${ currentFiveHour.source === 'estimated' ? '; 5-hour quota snapshot is estimated' : '' }.`,
          currentInterval, 1, weekly?.usedPercent ?? null, null, null, dataState, null, guardHoldUntil, weekly?.capturedAt ?? currentFiveHour.capturedAt,
          input.previousBurnEstimate, guardHoldUntil, input.previousSnapshot);
      }

      const intervalMinutes = Math.max(baseInterval, currentInterval);
      const estimatedWindows = [weekly, fiveHour].filter(window => window?.source === 'estimated').map(window => window?.id).join(', ');
      const sourceNote = estimatedWindows ? ` Estimated quota source: ${ estimatedWindows }.` : '';
      const staleReadingNote = dataState === 'stale'
        ? ` Stale weekly reading ${ weekly ? this.percent(this.clamp(weekly.usedPercent, 0, 100)) : 'unavailable' }%; stale 5-hour reading ${ fiveHour ? this.percent(this.clamp(fiveHour.usedPercent, 0, 100)) : 'unavailable' }%.`
        : '';
      const reason = dataState === 'fresh'
        ? `No weekly quota reading for ${ input.providerId ?? 'the heartbeat provider' } (5-hour only); steady pace at ${ intervalMinutes }m, work size 1.${ sourceNote }`
        : dataState === 'stale'
        ? `Quota data stale since ${ weekly?.capturedAt ?? 'unknown' };${ staleReadingNote } steady pace at ${ intervalMinutes }m, work size 1.${ sourceNote }`
        : `No usable quota data for ${ input.providerId ?? 'the heartbeat provider' }; steady pace at ${ intervalMinutes }m, work size 1.${ sourceNote }`;
      return this.makeDecision(input, nowMs, decidedAt, 'steady', reason, intervalMinutes, 1, weekly?.usedPercent ?? null, null, null, dataState, null, null, weekly?.capturedAt ?? null, input.previousBurnEstimate);
    }

    const resetAt = Date.parse(weekly.resetsAt!);
    const windowMinutes = weekly.windowMinutes!;
    const used = this.clamp(weekly.usedPercent, 0, 100) / 100;
    const startAt = resetAt - windowMinutes * 60_000;
    const elapsedFraction = this.clamp((nowMs - startAt) / (windowMinutes * 60_000), 0, 1);
    const remainingFraction = 1 - elapsedFraction;
    const target = this.target(input.budgetPace);
    const fairShare = target * elapsedFraction;
    const error = used - fairShare;
    // Quota usage is observed at capturedAt, which can lag a decision or stay
    // unchanged while a hold suppresses runs.
    const observedFraction = this.clamp((Date.parse(weekly.capturedAt!) - startAt) / (windowMinutes * 60_000), 0, 1);
    const burn = this.burnEstimate(input, weekly, used, observedFraction, windowMinutes);
    const burnEstimate = burn.value;
    // Project from that observation point so a held controller doesn't make its
    // forecast fall merely because time passed without a new sample.
    const projectedEnd = used + burnEstimate * (1 - observedFraction);
    const usedPct = used * 100;
    const targetPct = target * 100;
    const fairSharePct = fairShare * 100;
    const projectedEndPct = projectedEnd * 100;
    const estimatedSources = [weekly, currentFiveHour].filter((window): window is HeartbeatQuotaWindow => window?.source === 'estimated').map(window => `${ window.id } captured ${ window.capturedAt }`);
    const sourceNote = estimatedSources.length ? `; estimated quota snapshot: ${ estimatedSources.join(', ') }` : '';

    const priorPauseUntil = this.futureIso(input.pauseUntil, nowMs);
    const priorPauseMatchesWindow = !input.previousSnapshot || input.previousSnapshot.resetsAt === weekly.resetsAt;
    if (priorPauseUntil && priorPauseMatchesWindow && used >= 0.95) {
      return this.blocked(input, nowMs, decidedAt, 'pause', priorPauseUntil, priorPauseUntil, currentInterval, usedPct, 'fresh');
    }
    if (used >= 0.95 && resetAt - nowMs > 24 * 60 * 60 * 1000) {
      const pauseUntil = this.iso(resetAt);
      const nextDueAt = this.iso(resetAt + 60_000);
      return this.makeDecision(input, nowMs, decidedAt, 'pause',
        `Weekly quota ${ this.percent(usedPct) }% used (5% or less remains) with more than 24h to reset; pause until ${ pauseUntil }${ sourceNote }.`,
        currentInterval, 1, usedPct, fairSharePct, projectedEndPct, 'fresh', pauseUntil, null, weekly.capturedAt, burnEstimate, nextDueAt, burn.nextSnapshot);
    }

    const fiveHourUsed = currentFiveHour ? this.clamp(currentFiveHour.usedPercent, 0, 100) : null;
    if (currentFiveHour && fiveHourUsed !== null && fiveHourUsed >= 90) {
      const fiveHourReset = Date.parse(currentFiveHour.resetsAt!);
      const holdUntil = this.iso(fiveHourReset);
      return this.makeDecision(input, nowMs, decidedAt, 'hold',
        `5-hour quota is ${ this.percent(fiveHourUsed) }% used (90% guard); hold until ${ holdUntil }${ currentFiveHour.source === 'estimated' ? '; 5-hour quota snapshot is estimated' : '' }.`,
        currentInterval, 1, usedPct, fairSharePct, projectedEndPct, 'fresh', null, holdUntil, weekly.capturedAt, burnEstimate, holdUntil, burn.nextSnapshot);
    }

    const shouldSlow = error > 0.03 || projectedEnd > target + 0.02 || (input.budgetPace === 'hard-conserve' && error < -0.03);
    // Keep room for one last worst-case run while observations catch up. The
    // plant's maximum is 0.6% per work unit × four work units = 2.4 points.
    const oneMaximumRunReserve = 0.024;
    // Whole-percent snapshots and smoothed burn can overstate a low rate. Keep
    // the early-week buffer, but use the target in the final 12h to close small
    // forecast errors; the separate one-run reserve remains active throughout.
    const forecastHoldThreshold = remainingFraction <= HeartbeatQuotaPacer.lateWindowFraction
      ? target
      : Math.max(0, target - HeartbeatQuotaPacer.forecastHoldSafetyMargin);
    const shouldHold = used >= target || projectedEnd >= forecastHoldThreshold || projectedEnd + oneMaximumRunReserve >= 0.95 ||
      (input.budgetPace === 'hard-conserve' && error > 0) || (shouldSlow && currentInterval >= 240);
    if (shouldHold) {
      const fiveHourReset = currentFiveHour ? Date.parse(currentFiveHour.resetsAt!) : Number.NaN;
      const nextReview = nowMs + 60 * 60 * 1000;
      const holdUntil = this.iso(Number.isFinite(fiveHourReset) && fiveHourReset > nowMs ? Math.min(fiveHourReset, nextReview) : nextReview);
      return this.makeDecision(input, nowMs, decidedAt, 'hold',
        `Used ${ this.percent(usedPct) }% vs fair ${ this.percent(fairSharePct) }% (f=${ this.percent(elapsedFraction * 100) / 100 }), projected ${ this.percent(projectedEndPct) }% vs target ${ this.percent(targetPct) }%; hold until ${ holdUntil }${ sourceNote }.`,
        currentInterval, 1, usedPct, fairSharePct, projectedEndPct, 'fresh', null, holdUntil, weekly.capturedAt, burnEstimate, holdUntil, burn.nextSnapshot);
    }

    const lastDay = remainingFraction < 1 / 7;
    // Never speed up blind: without a fresh 5-hour reading, hold steady instead
    // of accelerating. A current-but-stale reading still feeds the 90% hold above.
    const fiveHourFresh = !!currentFiveHour && this.isFresh(currentFiveHour);
    const shouldAccelerate = error < -0.03 && projectedEnd < target - 0.02 && input.budgetPace !== 'hard-conserve' &&
      fiveHourFresh && fiveHourUsed !== null && fiveHourUsed < 75 && (!lastDay || projectedEnd <= 0.93);
    if (!shouldAccelerate && !shouldSlow) {
      const reason = `Used ${ this.percent(usedPct) }% vs fair ${ this.percent(fairSharePct) }% (f=${ this.percent(elapsedFraction * 100) / 100 }), projected ${ this.percent(projectedEndPct) }% vs target ${ this.percent(targetPct) }%; within the ±3pt band, steady at ${ currentInterval }m, work ${ currentWorkSize}${ sourceNote}.`;
      return this.makeDecision(input, nowMs, decidedAt, 'steady', reason, currentInterval, currentWorkSize, usedPct, fairSharePct, projectedEndPct, 'fresh', null, null, weekly.capturedAt, burnEstimate, undefined, burn.nextSnapshot);
    }

    const requiredBurn = Math.max(0, target - used) / Math.max(remainingFraction, 0.01);
    const ratio = this.clamp(requiredBurn / Math.max(burnEstimate, 0.02), 0.5, 2);
    const paceInterval = Math.max(5, currentInterval);
    const demand = currentWorkSize / paceInterval;
    const adjustedDemand = demand * Math.pow(ratio, 0.7);
    let intervalMinutes = this.clamp(currentWorkSize / Math.max(adjustedDemand, 0.0001), 5, 240);
    let workSize = currentWorkSize;
    let mode: HeartbeatPaceMode = shouldSlow ? 'slow' : 'accelerate';
    if (shouldSlow) {
      intervalMinutes = Math.max(paceInterval, intervalMinutes);
      workSize = 1;
    } else {
      // Avoid multiplicative runaway: shorten the interval by at most 20% per
      // decision, then increase batch size by at most one unit per decision.
      intervalMinutes = Math.max(intervalMinutes, paceInterval * 0.8);
      if (intervalMinutes <= 5 && ratio > 1) {
        workSize = Math.min(currentWorkSize + 1, 4, Math.ceil(adjustedDemand * 5));
      }
    }
    if (lastDay && mode === 'accelerate') workSize = Math.min(workSize, 2);
    intervalMinutes = this.clamp(intervalMinutes, 5, 240);
    const reason = `Used ${ this.percent(usedPct) }% vs fair ${ this.percent(fairSharePct) }% (f=${ this.percent(elapsedFraction * 100) / 100 }), projected ${ this.percent(projectedEndPct) }% vs target ${ this.percent(targetPct) }% -> ${ mode }: ${ currentInterval }m→${ intervalMinutes }m, work ${ currentWorkSize }→${ workSize }${ sourceNote}.`;
    return this.makeDecision(input, nowMs, decidedAt, mode, reason, intervalMinutes, workSize, usedPct, fairSharePct, projectedEndPct, 'fresh', null, null, weekly.capturedAt, burnEstimate, undefined, burn.nextSnapshot);
  }

  private blocked(
    input: HeartbeatQuotaPaceInput,
    nowMs: number,
    decidedAt: string,
    mode: 'pause' | 'hold',
    until: string,
    pauseUntil: string | null,
    intervalMinutes: number,
    usedPercent: number | null,
    dataState: QuotaDataState,
  ): HeartbeatQuotaPaceDecision {
    const estimated = [input.weeklyWindow, input.fiveHourWindow].filter(window => window?.source === 'estimated').map(window => window?.id).join(', ');
    const estimatedText = estimated ? `; ${ estimated } quota snapshot is estimated` : '';
    const stateText = dataState === 'fresh' ? estimatedText : `; quota data ${ dataState } since ${ input.weeklyWindow?.capturedAt ?? 'unknown' }, retaining the previous block${ estimatedText }`;
    const reason = mode === 'pause'
      ? `Quota pause remains latched until reset at ${ until }${ stateText }.`
      : `Quota hold remains latched until ${ until }${ stateText }.`;
    return this.makeDecision(input, nowMs, decidedAt, mode, reason, intervalMinutes, 1, usedPercent, null, null, dataState, pauseUntil, mode === 'hold' ? until : null, input.weeklyWindow?.capturedAt ?? null, input.previousBurnEstimate, mode === 'pause' ? this.iso(Date.parse(until) + 60_000) : until);
  }

  private burnEstimate(
    input: HeartbeatQuotaPaceInput,
    weekly: HeartbeatQuotaWindow,
    used: number,
    observedFraction: number,
    windowMinutes: number,
  ): { value: number; nextSnapshot: HeartbeatQuotaPaceSnapshot | null } {
    const previous = input.previousSnapshot;
    const currentSnapshot = this.snapshot(weekly);
    const cumulativeBurn = used / Math.max(observedFraction, 0.05);
    if (!previous || previous.resetsAt !== weekly.resetsAt || previous.windowMinutes !== windowMinutes ||
        used < previous.usedPercent / 100 - 0.05) {
      return { value: cumulativeBurn, nextSnapshot: currentSnapshot };
    }
    const previousAt = Date.parse(previous.capturedAt);
    const currentAt = Date.parse(weekly.capturedAt!);
    if (!Number.isFinite(previousAt) || !Number.isFinite(currentAt) || currentAt < previousAt) {
      return { value: cumulativeBurn, nextSnapshot: currentSnapshot };
    }
    const previousFraction = this.clamp((previousAt - (Date.parse(weekly.resetsAt!) - windowMinutes * 60_000)) / (windowMinutes * 60_000), 0, 1);
    const fractionDelta = observedFraction - previousFraction;
    if (currentAt - previousAt < 60 * 60_000) {
      return {
        value: this.number(input.previousBurnEstimate, cumulativeBurn),
        nextSnapshot: previous,
      };
    }
    if (fractionDelta <= 0) return { value: this.number(input.previousBurnEstimate, cumulativeBurn), nextSnapshot: currentSnapshot };
    const instant = Math.max(0, (used - previous.usedPercent / 100) / fractionDelta);
    const prior = this.number(input.previousBurnEstimate, instant);
    const elapsedHours = (currentAt - previousAt) / 3_600_000;
    // React faster to new high usage, but retain that signal longer when an
    // idle observation follows; whole-percent samples can hide short bursts.
    const halfLifeHours = instant >= prior ? 12 : 24;
    const alpha = 1 - Math.pow(2, -elapsedHours / halfLifeHours);
    return { value: prior + alpha * (instant - prior), nextSnapshot: currentSnapshot };
  }

  private snapshot(window: HeartbeatQuotaWindow): HeartbeatQuotaPaceSnapshot {
    return {
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt!,
      windowMinutes: window.windowMinutes!,
      capturedAt: window.capturedAt!,
    };
  }

  private target(pace: HeartbeatBudgetPace): number {
    if (pace === 'spend') return 0.93;
    if (pace === 'conserve' || pace === 'hard-conserve') return 0.80;
    return 0.90;
  }

  /** The same freshness rule budget/status reports use (QuotaFreshness.classify). */
  private isFresh(window: HeartbeatQuotaWindow): boolean {
    return this.freshness.classify({ ...window, label: window.id, capturedAt: window.capturedAt ?? '' }) === 'fresh';
  }

  private usableWindow(window: HeartbeatQuotaWindow | null): boolean {
    return !!window && Number.isFinite(window.usedPercent) && !!window.resetsAt && Number.isFinite(Date.parse(window.resetsAt)) &&
      Number.isFinite(window.windowMinutes) && (window.windowMinutes ?? 0) > 0 && !!window.capturedAt && Number.isFinite(Date.parse(window.capturedAt));
  }

  private makeDecision(
    input: HeartbeatQuotaPaceInput,
    nowMs: number,
    decidedAt: string,
    mode: HeartbeatPaceMode,
    reason: string,
    intervalMinutes: number,
    workSize: number,
    usedPercent: number | null,
    fairSharePercent: number | null,
    projectedEndPercent: number | null,
    dataState: QuotaDataState,
    pauseUntil: string | null,
    holdUntil: string | null,
    quotaCapturedAt: string | null,
    burnEstimate: number | null,
    overrideNextDueAt?: string,
    nextSnapshot: HeartbeatQuotaPaceSnapshot | null = input.previousSnapshot,
  ): HeartbeatQuotaPaceDecision {
    const start = Number.isFinite(input.lastRunStartedAtMs) && (input.lastRunStartedAtMs ?? 0) > 0 ? input.lastRunStartedAtMs! : nowMs;
    const nextDueAt = overrideNextDueAt ?? this.iso(start + intervalMinutes * 60_000);
    return {
      providerId: input.providerId,
      mode,
      reason,
      intervalMinutes,
      // Nothing runs while held or paused, so report no work.
      workSize: mode === 'hold' || mode === 'pause' ? 0 : workSize,
      usedPercent,
      fairSharePercent,
      projectedEndPercent,
      dataState,
      pauseUntil,
      holdUntil,
      quotaCapturedAt,
      burnEstimate,
      nextSnapshot,
      nextDueAt,
      decidedAt,
    };
  }

  private clamp(value: number, min: number, max: number): number {
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
  }

  private number(value: number | null | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  }

  private futureIso(value: string | null, nowMs: number): string | null {
    const at = value ? Date.parse(value) : Number.NaN;
    return Number.isFinite(at) && at > nowMs ? this.iso(at) : null;
  }

  private percent(value: number): number { return Math.round(value * 10) / 10 }
  private iso(value: number): string { return new Date(value).toISOString() }
}
