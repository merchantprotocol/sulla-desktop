// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { UsageLimitSnapshot, UsageLimitWindow } from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';

export interface ProviderLimitNormalizer {
  readonly providerId: string;
  normalize(event: unknown): UsageLimitSnapshot | null;
}

abstract class BaseLimitNormalizer implements ProviderLimitNormalizer {
  abstract readonly providerId: string;
  constructor(
    protected readonly codec: UsageRecordCodec,
    protected readonly now: () => Date,
  ) {}
  abstract normalize(event: unknown): UsageLimitSnapshot | null;

  protected result(windows: UsageLimitWindow[]): UsageLimitSnapshot | null {
    if (!windows.length) return null;
    const captures = windows.map((window) => Date.parse(window.capturedAt)).filter(Number.isFinite);
    return {
      providerId: this.providerId,
      capturedAt: captures.length ? new Date(Math.max(...captures)).toISOString() : '',
      windows,
    };
  }

  protected collect(
    source: Record<string, unknown>,
    keys: Array<[string, string]>,
    capturedAt: string,
  ): UsageLimitWindow[] {
    const windows: UsageLimitWindow[] = [];
    const seen = new Set<string>();
    for (const [key, label] of keys) {
      const value = source[key];
      if (!this.codec.object(value)) continue;
      const id = this.stableId(key);
      if (seen.has(id)) continue;
      const parsed = this.codec.window(value, id, label, capturedAt, 'live');
      if (parsed) windows.push(parsed);
      seen.add(id);
    }
    return windows;
  }

  protected stableId(value: string): string {
    const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (normalized === 'fivehour' || normalized === '5_hour' || normalized === '5hour') return 'five_hour';
    if (normalized === 'sevenday') return 'seven_day';
    return normalized || 'current';
  }
}

export class ClaudeLimitNormalizer extends BaseLimitNormalizer {
  readonly providerId = 'claude-code';

  normalize(event: unknown): UsageLimitSnapshot | null {
    if (!this.codec.object(event)) return null;
    const type = String(event.type ?? event.event ?? '').toLowerCase();
    const payload = [event.rate_limit, event.rate_limit_info, event.rate_limits, event.data].find((value) =>
      this.codec.object(value),
    ) as Record<string, unknown> | undefined;
    if (!type.includes('rate_limit') && !payload) return null;
    const source = payload ?? event;
    const capturedAt = this.now().toISOString();
    const windowKeys: Array<[string, string]> = [
      ['five_hour', '5-hour'],
      ['fiveHour', '5-hour'],
      ['primary', '5-hour'],
      ['weekly', 'Weekly'],
      ['seven_day', 'Weekly'],
      ['seven_day_opus', 'Weekly · Opus'],
      ['seven_day_sonnet', 'Weekly · Sonnet'],
      ['secondary', 'Weekly'],
    ];
    // Claude Code 2.1.x puts per-window usage under rate_limit_info.unifiedWindows
    // ({ seven_day: { status, resetsAt, utilization } }); the top level only names the window.
    const unified = [source.unifiedWindows, source.unified_windows].find((value) => this.codec.object(value)) as
      Record<string, unknown> | undefined;
    const windows = unified ? this.collect(unified, windowKeys, capturedAt) : [];
    if (!windows.length) windows.push(...this.collect(source, windowKeys, capturedAt));
    if (!windows.length) {
      const rawId = source.rateLimitType ?? source.rate_limit_type ?? source.window ?? source.id;
      // An event that does not name its window cannot be attributed to one: storing it
      // under a made-up id leaves an orphan no later reading ever replaces.
      if (typeof rawId !== 'string' || !rawId.trim()) return null;
      const id = this.stableId(rawId);
      const normalized = { ...source };
      const hasUsage = ['usedPercent', 'used_percentage', 'used_percent', 'percent_used', 'utilization', 'used']
        .some((key) => normalized[key] !== undefined && normalized[key] !== null && normalized[key] !== '');
      const status = String(source.status ?? '').toLowerCase();
      if (!hasUsage && (status === 'rejected' || status === 'exceeded')) normalized.usedPercent = 100;
      const single = this.codec.window(normalized, id, undefined, capturedAt, 'live');
      if (single) windows.push(single);
    }
    return this.result(windows);
  }

  /** Claude names one window several ways across CLI versions; persist each under one id. */
  protected override stableId(value: string): string {
    const id = super.stableId(value);
    if (id === 'primary') return 'five_hour';
    if (id === 'weekly' || id === 'secondary') return 'seven_day';
    return id;
  }
}

export class CodexLimitNormalizer extends BaseLimitNormalizer {
  readonly providerId = 'codex';

  normalize(event: unknown): UsageLimitSnapshot | null {
    if (!this.codec.object(event)) return null;
    const capturedAt = this.now().toISOString();
    const response = this.codec.object(event.result) ? event.result : event;
    const appServer = this.appServerWindows(response, capturedAt);
    if (appServer) return appServer;
    const headers = this.headerWindows(event, capturedAt);
    if (headers) return headers;

    const msg = this.codec.object(event.msg) ? event.msg : undefined;
    const info = this.codec.object(msg?.info) ? msg.info : undefined;
    const usage = this.codec.object(event.usage) ? event.usage : undefined;
    const envelope = this.codec.object(event.payload) ? event.payload : undefined;
    const envelopeInfo = this.codec.object(envelope?.info) ? envelope.info : undefined;
    const envelopeUsage = this.codec.object(envelope?.usage) ? envelope.usage : undefined;
    // Codex token-count rates arrive on a small set of documented event envelopes.
    const item = this.codec.object(event.item) ? event.item : undefined;
    const itemInfo = this.codec.object(item?.info) ? item.info : undefined;
    const payload = [
      event.rate_limits,
      usage?.rate_limits,
      msg?.rate_limits,
      info?.rate_limits,
      item?.rate_limits,
      itemInfo?.rate_limits,
      envelope?.rate_limits,
      envelopeUsage?.rate_limits,
      envelopeInfo?.rate_limits,
    ]
      .find((value) => this.codec.object(value)) as Record<string, unknown> | undefined;
    if (!payload) return null;
    const windows = this.collectCodexWindows(payload, [
      ['primary', '5-hour'],
      ['primary_window', '5-hour'],
      ['secondary', 'Weekly'],
      ['secondary_window', 'Weekly'],
    ], capturedAt);
    return this.result(windows);
  }

  private appServerWindows(response: Record<string, unknown>, capturedAt: string): UsageLimitSnapshot | null {
    const byLimitId = this.codec.object(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : undefined;
    const codexBucket = byLimitId && this.codec.object(byLimitId.codex) ? byLimitId.codex : undefined;
    const defaultBucket = this.codec.object(response.rateLimits) ? response.rateLimits : undefined;
    for (const bucket of [codexBucket, defaultBucket]) {
      if (!bucket) continue;
      const windows = this.collectCodexWindows(bucket, [
        ['primary', '5-hour'],
        ['secondary', 'Weekly'],
      ], capturedAt);
      if (windows.length) return this.result(windows);
    }
    return null;
  }

  /**
   * Codex's backend reports quota on every response as `x-codex-<primary|secondary>-*`
   * headers; the provider bridge forwards them as `{ headers }`. A usage-limit 429
   * carries the same headers, so an exhausted account is still a live reading.
   */
  private headerWindows(event: Record<string, unknown>, capturedAt: string): UsageLimitSnapshot | null {
    const headers = event.headers;
    if (!this.codec.object(headers)) return null;
    const buckets: Record<string, Record<string, unknown>> = {};
    for (const key of ['primary', 'secondary']) {
      const prefix = `x-codex-${ key }-`;
      const used = headers[`${ prefix }used-percent`];
      if (used === undefined) continue;
      buckets[key] = {
        used_percent: used,
        window_minutes: headers[`${ prefix }window-minutes`],
        resets_at: headers[`${ prefix }reset-at`] !== undefined ? Number(headers[`${ prefix }reset-at`]) : undefined,
        resets_in_seconds: headers[`${ prefix }reset-after-seconds`],
      };
    }
    const windows = this.collectCodexWindows(buckets, [
      ['primary', '5-hour'],
      ['secondary', 'Weekly'],
    ], capturedAt);
    return this.result(windows);
  }

  private collectCodexWindows(
    source: Record<string, unknown>,
    keys: Array<[string, string]>,
    capturedAt: string,
  ): UsageLimitWindow[] {
    const windows: UsageLimitWindow[] = [];
    const seen = new Set<string>();
    for (const [key, fallbackLabel] of keys) {
      const value = source[key];
      if (!this.codec.object(value)) continue;
      const rawMinutes = value.window_duration_mins ?? value.windowDurationMins ?? value.window_minutes ?? value.windowMinutes;
      const explicitMinutes = this.codec.finite(rawMinutes);
      const rawSeconds = value.limit_window_seconds ?? value.limitWindowSeconds;
      const explicitSeconds = this.codec.finite(rawSeconds);
      const windowMinutes = explicitMinutes > 0 ? explicitMinutes : explicitSeconds > 0 ? explicitSeconds / 60 : 0;
      // Keep persisted Codex IDs stable across app-server and rollout sources,
      // while letting duration—not primary/secondary position—identify the window.
      const durationIdentity = windowMinutes === 300 ? 'primary' : windowMinutes === 10_080 ? 'secondary' : '';
      let id = durationIdentity || this.stableId(key);
      if (!durationIdentity && seen.has(id)) {
        // A duration-less secondary can follow a primary window whose explicit
        // 10,080-minute duration already claimed the secondary identity.
        id = ['primary', 'secondary'].find(candidate => !seen.has(candidate)) ?? '';
      }
      if (!id) continue;
      if (seen.has(id)) continue;
      const label = windowMinutes === 300 ? '5-hour' : windowMinutes === 10_080 ? 'Weekly' : fallbackLabel;
      const window = this.codec.window(value, id, label, capturedAt, 'live');
      if (window) windows.push(window);
      seen.add(id);
    }
    return windows;
  }
}

export class ProviderLimitNormalizerRegistry {
  private readonly strategies: ReadonlyMap<string, ProviderLimitNormalizer>;
  constructor(strategies: ProviderLimitNormalizer[]) {
    this.strategies = new Map(strategies.map((strategy) => [strategy.providerId, strategy]));
  }
  normalize(providerId: string, event: unknown): UsageLimitSnapshot | null {
    return this.strategies.get(providerId)?.normalize(event) ?? null;
  }
}
