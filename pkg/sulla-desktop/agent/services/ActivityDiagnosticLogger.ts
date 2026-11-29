// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '@pkg/utils/logging';

export type ActivityDiagnosticCategory = 'request_start' | 'tool_start' | 'tool_end';
export type ActivityDiagnosticStage = 'spawn' | 'run' | 'publisher';

export interface ActivityDiagnosticSink { debug(message: string): void }

export interface ActivityDiagnosticPort {
  spawnTaskKey(taskKey: string): void;
  runAction(taskKey: string, category: ActivityDiagnosticCategory, cumulativeCount: number): void;
  publishRow(rowId: string, actionCount: number, snapshotVersion: number): void;
  clearTaskKey(taskKey: string): void;
}

/** Whitelisted, production-enabled activity trace, coalesced to one line/key/second. */
export class ActivityDiagnosticLogger implements ActivityDiagnosticPort {
  private static readonly rateLimitMs = 1_000;
  private static readonly stages: readonly ActivityDiagnosticStage[] = ['spawn', 'run', 'publisher'];
  private readonly lastLoggedAt = new Map<string, number>();
  private readonly nextStage = new Map<string, ActivityDiagnosticStage>();
  private readonly pending = new Map<string, Map<ActivityDiagnosticStage, string>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly sink: ActivityDiagnosticSink = Logging.background,
    private readonly clock: () => number = Date.now,
  ) {}

  spawnTaskKey(taskKey: string): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key) return;
    this.enqueue(key, 'spawn', `[activity-diag] spawn key=${ key }`);
  }

  runAction(taskKey: string, category: ActivityDiagnosticCategory, cumulativeCount: number): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key || !['request_start', 'tool_start', 'tool_end'].includes(category)) return;
    if (!Number.isSafeInteger(cumulativeCount) || cumulativeCount < 0) return;
    this.enqueue(key, 'run', `[activity-diag] run key=${ key } event=${ category } count=${ cumulativeCount }`);
  }

  publishRow(rowId: string, actionCount: number, snapshotVersion: number): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(rowId);
    if (!key || !Number.isSafeInteger(actionCount) || actionCount < 0 || !Number.isSafeInteger(snapshotVersion) || snapshotVersion < 0) return;
    this.enqueue(key, 'publisher', `[activity-diag] publisher row=${ key } actionCount=${ actionCount } version=${ snapshotVersion }`);
  }

  clearTaskKey(taskKey: string): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key) return;
    const timer = this.timers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(key);
    this.pending.delete(key);
    this.nextStage.delete(key);
  }

  private enqueue(key: string, stage: ActivityDiagnosticStage, line: string): void {
    const entries = this.pending.get(key) ?? new Map<ActivityDiagnosticStage, string>();
    entries.set(stage, line);
    this.pending.set(key, entries);

    const last = this.lastLoggedAt.get(key);
    const now = this.clock();
    if (last === undefined || now - last >= ActivityDiagnosticLogger.rateLimitMs) {
      this.flush(key, now);
      return;
    }
    this.schedule(key, last + ActivityDiagnosticLogger.rateLimitMs - now);
  }

  private flush(key: string, now: number): void {
    const entries = this.pending.get(key);
    if (!entries?.size) return;
    const last = this.lastLoggedAt.get(key);
    if (last !== undefined && now - last < ActivityDiagnosticLogger.rateLimitMs) {
      this.schedule(key, last + ActivityDiagnosticLogger.rateLimitMs - now);
      return;
    }

    const preferred = this.nextStage.get(key) ?? ActivityDiagnosticLogger.stages[0];
    const start = ActivityDiagnosticLogger.stages.indexOf(preferred);
    let selected: ActivityDiagnosticStage | undefined;
    for (let offset = 0; offset < ActivityDiagnosticLogger.stages.length; offset++) {
      const candidate = ActivityDiagnosticLogger.stages[(start + offset) % ActivityDiagnosticLogger.stages.length];
      if (entries.has(candidate)) { selected = candidate; break }
    }
    if (!selected) return;

    const line = entries.get(selected)!;
    entries.delete(selected);
    this.lastLoggedAt.set(key, now);
    const selectedIndex = ActivityDiagnosticLogger.stages.indexOf(selected);
    this.nextStage.set(key, ActivityDiagnosticLogger.stages[(selectedIndex + 1) % ActivityDiagnosticLogger.stages.length]);
    try { this.sink.debug(line) } catch { /* Diagnostics must never interrupt activity tracking. */ }

    if (entries.size) this.schedule(key, ActivityDiagnosticLogger.rateLimitMs);
    else {
      this.pending.delete(key);
      this.nextStage.delete(key);
    }
  }

  private schedule(key: string, delayMs: number): void {
    if (this.timers.has(key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.flush(key, this.clock());
    }, Math.max(1, delayMs));
    this.timers.set(key, timer);
  }

  private static safeTaskKey(value: string): string | undefined {
    return typeof value === 'string' && value.length <= 192 && /^[A-Za-z0-9_.:-]+#\d+$/.test(value) ? value : undefined;
  }
}
