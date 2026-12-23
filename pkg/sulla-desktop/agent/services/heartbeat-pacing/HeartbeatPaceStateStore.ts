// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '../../database/models/SullaSettingsModel';
import type { HeartbeatQuotaPaceDecision, HeartbeatQuotaPaceSnapshot } from './HeartbeatQuotaPacer';

export interface HeartbeatPaceState {
  providerId: string | null;
  previousSnapshot: HeartbeatQuotaPaceSnapshot | null;
  previousBurnEstimate: number | null;
  pauseUntil: string | null;
  holdUntil: string | null;
  lastIntervalMinutes: number | null;
  lastWorkSize: number | null;
}

interface HeartbeatPaceSettings {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
}

/** Durable settings-backed history for the pure pacing controller. */
export class HeartbeatPaceStateStore {
  constructor(private readonly settings: HeartbeatPaceSettings = SullaSettingsModel) {}

  async readState(): Promise<HeartbeatPaceState> {
    const value = await this.settings.get('heartbeatPaceState', null);
    const parsed = this.object(value);
    if (!parsed) return this.emptyState();
    return {
      providerId: typeof parsed.providerId === 'string' ? parsed.providerId : null,
      previousSnapshot: this.snapshot(parsed.previousSnapshot),
      previousBurnEstimate: this.optionalNumber(parsed.previousBurnEstimate),
      pauseUntil: typeof parsed.pauseUntil === 'string' ? parsed.pauseUntil : null,
      holdUntil: typeof parsed.holdUntil === 'string' ? parsed.holdUntil : null,
      lastIntervalMinutes: this.optionalNumber(parsed.lastIntervalMinutes),
      lastWorkSize: this.optionalNumber(parsed.lastWorkSize),
    };
  }

  async readDecision(): Promise<HeartbeatQuotaPaceDecision | null> {
    const value = await this.settings.get('heartbeatPaceDecision', null);
    const parsed = this.object(value);
    if (!parsed || !['pause', 'hold', 'slow', 'accelerate', 'steady'].includes(String(parsed.mode)) ||
        typeof parsed.nextDueAt !== 'string' || !Number.isFinite(Date.parse(parsed.nextDueAt)) ||
        typeof parsed.intervalMinutes !== 'number' || !Number.isFinite(parsed.intervalMinutes)) return null;
    return {
      providerId: typeof parsed.providerId === 'string' ? parsed.providerId : typeof parsed.provider === 'string' ? parsed.provider : null,
      mode: parsed.mode as HeartbeatQuotaPaceDecision['mode'],
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'Restored saved heartbeat pace decision.',
      intervalMinutes: parsed.intervalMinutes,
      workSize: this.optionalNumber(parsed.workSize) ?? 1,
      usedPercent: this.optionalNumber(parsed.usedPercent ?? parsed.usedPct),
      fairSharePercent: this.optionalNumber(parsed.fairSharePercent ?? parsed.fairSharePct),
      projectedEndPercent: this.optionalNumber(parsed.projectedEndPercent ?? parsed.projectedEndPct),
      dataState: (parsed.dataState ?? parsed.quotaDataState ?? 'missing') as HeartbeatQuotaPaceDecision['dataState'],
      pauseUntil: typeof parsed.pauseUntil === 'string' ? parsed.pauseUntil : null,
      holdUntil: typeof parsed.holdUntil === 'string' ? parsed.holdUntil : null,
      quotaCapturedAt: typeof parsed.quotaCapturedAt === 'string' ? parsed.quotaCapturedAt : null,
      burnEstimate: this.optionalNumber(parsed.burnEstimate),
      nextSnapshot: this.snapshot(parsed.nextSnapshot),
      nextDueAt: parsed.nextDueAt,
      decidedAt: typeof parsed.decidedAt === 'string' ? parsed.decidedAt : new Date(0).toISOString(),
    };
  }

  async save(state: HeartbeatPaceState, decision: HeartbeatQuotaPaceDecision): Promise<void> {
    await this.settings.set('heartbeatPaceState', JSON.stringify(state));
    // ProviderUsageService reads this same setting via its repository and accepts JSON text.
    await this.settings.set('heartbeatPaceDecision', JSON.stringify({
      provider: decision.providerId,
      mode: decision.mode,
      reason: decision.reason,
      intervalMinutes: decision.intervalMinutes,
      workSize: decision.workSize,
      usedPct: decision.usedPercent,
      fairSharePct: decision.fairSharePercent,
      projectedEndPct: decision.projectedEndPercent,
      dataState: decision.dataState,
      nextDueAt: decision.nextDueAt,
      decidedAt: decision.decidedAt,
      pauseUntil: decision.pauseUntil,
      holdUntil: decision.holdUntil,
      quotaCapturedAt: decision.quotaCapturedAt,
      burnEstimate: decision.burnEstimate,
      nextSnapshot: decision.nextSnapshot,
    }));
  }

  private snapshot(value: unknown): HeartbeatQuotaPaceSnapshot | null {
    const parsed = this.object(value);
    return parsed && typeof parsed.usedPercent === 'number' && Number.isFinite(parsed.usedPercent) &&
      typeof parsed.resetsAt === 'string' && Number.isFinite(Date.parse(parsed.resetsAt)) &&
      typeof parsed.windowMinutes === 'number' && Number.isFinite(parsed.windowMinutes) && parsed.windowMinutes > 0 &&
      typeof parsed.capturedAt === 'string' && Number.isFinite(Date.parse(parsed.capturedAt))
      ? {
          usedPercent: parsed.usedPercent,
          resetsAt: parsed.resetsAt,
          windowMinutes: parsed.windowMinutes,
          capturedAt: parsed.capturedAt,
        }
      : null;
  }

  private object(value: unknown): Record<string, unknown> | null {
    const parsed = typeof value === 'string' ? this.json(value) : value;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  }

  private json(value: string): unknown {
    try { return JSON.parse(value) as unknown } catch { return null }
  }

  private optionalNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  private emptyState(): HeartbeatPaceState {
    return {
      providerId: null,
      previousSnapshot: null,
      previousBurnEstimate: null,
      pauseUntil: null,
      holdUntil: null,
      lastIntervalMinutes: null,
      lastWorkSize: null,
    };
  }
}
