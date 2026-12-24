// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { CliUsageRecord, UsageLimitSnapshot, UsageLimitWindow } from './ProviderUsageTypes';

export class UsageRecordCodec {
  constructor(private readonly now: () => Date = () => new Date()) {}

  finite(value: unknown): number {
    const number = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(number) ? number : 0;
  }
  sanitize(record: CliUsageRecord): CliUsageRecord {
    const optional = (value: unknown) =>
      value === undefined || value === null || value === '' ? undefined : this.finite(value);
    return {
      ts: typeof record.ts === 'string' ? record.ts : this.now().toISOString(),
      model: typeof record.model === 'string' ? record.model : undefined,
      input_tokens: optional(record.input_tokens),
      output_tokens: optional(record.output_tokens),
      total_tokens: optional(record.total_tokens),
      cached_input_tokens: optional(record.cached_input_tokens),
      cache_creation_input_tokens: optional(record.cache_creation_input_tokens),
      cache_read_input_tokens: optional(record.cache_read_input_tokens),
      cost_usd: optional(record.cost_usd),
      duration_ms: optional(record.duration_ms),
    };
  }
  records(raw: unknown): CliUsageRecord[] {
    const parsed = typeof raw === 'string' ? this.json(raw) : raw;
    return Array.isArray(parsed)
      ? parsed.filter((item) => this.object(item)).map((item) => this.sanitize(item as CliUsageRecord))
      : [];
  }
  snapshot(raw: unknown): UsageLimitSnapshot | null {
    const parsed = typeof raw === 'string' ? this.json(raw) : raw;
    if (!this.object(parsed) || !Array.isArray(parsed.windows)) return null;
    const snapshotCapture = this.isoTimestamp(parsed.capturedAt) ?? '';
    const snapshotSource = parsed.source === 'estimated' ? 'estimated' : 'live';
    const windows = parsed.windows
      .filter((item) => this.object(item))
      .map((item) => this.window(
        item,
        String(item.id ?? 'window'),
        typeof item.label === 'string' ? item.label : undefined,
        snapshotCapture,
        snapshotSource,
      ))
      .filter(Boolean) as UsageLimitWindow[];
    return windows.length
      ? {
          providerId: String(parsed.providerId ?? ''),
          capturedAt: this.newestCaptureAt(windows, snapshotCapture),
          windows,
        }
      : null;
  }
  window(
    source: Record<string, any>,
    id: string,
    label?: string,
    capturedAtFallback = this.now().toISOString(),
    sourceFallback: 'live' | 'estimated' = 'live',
  ): UsageLimitWindow | null {
    const usedKeys = ['usedPercent', 'used_percentage', 'used_percent', 'percent_used', 'utilization', 'used'];
    const rawUsed = usedKeys.map((key) => source[key]).find((value) => value !== undefined && value !== null && value !== '');
    if (rawUsed === undefined) return null;
    let used = Number(rawUsed);
    if (!Number.isFinite(used)) return null;
    if (
      used > 0 &&
      used <= 1 &&
      source.usedPercent === undefined &&
      source.used_percentage === undefined &&
      source.used_percent === undefined &&
      source.percent_used === undefined
    ) used *= 100;

    const capturedAt = this.isoTimestamp(source.capturedAt) ?? this.isoTimestamp(capturedAtFallback) ?? '';
    const resetValue = source.resets_at ?? source.reset_at ?? source.reset_time ?? source.resetsAt ?? source.resetAt;
    let resetsAt = this.resetTime(resetValue);
    if (!resetsAt) {
      const resetInSeconds = source.resets_in_seconds ?? source.resetsInSeconds;
      const seconds = Number(resetInSeconds);
      const capturedMs = Date.parse(capturedAt);
      if (resetInSeconds !== undefined && resetInSeconds !== null && resetInSeconds !== '' &&
          Number.isFinite(seconds) && seconds >= 0 && Number.isFinite(capturedMs)) {
        resetsAt = this.isoTimestamp(capturedMs + seconds * 1000);
      }
    }

    const rawMinutes = source.window_duration_mins ?? source.windowDurationMins ?? source.window_minutes ?? source.windowMinutes;
    let minutes = Number(rawMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      const seconds = Number(source.limit_window_seconds ?? source.limitWindowSeconds);
      minutes = Number.isFinite(seconds) && seconds > 0 ? seconds / 60 : this.windowMinutesFromId(id);
    }
    if (!Number.isFinite(minutes) || minutes <= 0) minutes = 0;

    return {
      id,
      label: this.windowLabel(id, label, minutes),
      usedPercent: Math.max(0, Math.min(100, used)),
      resetsAt,
      windowMinutes: minutes || null,
      capturedAt,
      source: source.source === 'estimated' ? 'estimated' : source.source === 'live' ? 'live' : sourceFallback,
    };
  }
  object(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
  humanize(value: string): string {
    return value.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
  }
  private json(value: string): unknown {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  private isoTimestamp(value: unknown): string | null {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const parsed = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(parsed)) return null;
    try {
      return new Date(parsed).toISOString();
    } catch {
      return null;
    }
  }
  private newestCaptureAt(windows: UsageLimitWindow[], fallback: string): string {
    const captures = windows.map((window) => Date.parse(window.capturedAt)).filter(Number.isFinite);
    return captures.length ? new Date(Math.max(...captures)).toISOString() : fallback;
  }
  private resetTime(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      const milliseconds = value < 10_000_000_000 ? value * 1000 : value;
      try {
        return new Date(milliseconds).toISOString();
      } catch {
        return null;
      }
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
    }
    return null;
  }
  private windowMinutesFromId(value: string): number {
    if (/five.?hour|primary|5.?hour/i.test(value)) return 300;
    if (/week|seven.?day|secondary/i.test(value)) return 10_080;
    return 0;
  }
  private windowLabel(id: string, fallback: string | undefined, minutes: number): string {
    if (/seven.?day.?opus/i.test(id)) return 'Weekly · Opus';
    if (/seven.?day.?sonnet/i.test(id)) return 'Weekly · Sonnet';
    if (/five.?hour|primary|5.?hour/i.test(id) || minutes === 300) return '5-hour';
    if (/week|seven.?day|secondary/i.test(id) || minutes === 10_080) return 'Weekly';
    return fallback ?? this.humanize(id);
  }
}
