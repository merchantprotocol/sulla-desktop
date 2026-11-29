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
  publishRow(taskKey: string, actionCount: number, snapshotVersion: number): void;
  clearTaskKey(taskKey: string): void;
}

/**
 * Whitelisted, production-enabled activity trace (keys, event type names and
 * counts only). A key/stage logs only when its count changes, and the whole
 * logger emits at most `maxLinesPerWindow` lines per second: excess lines are
 * dropped and summarized by count on the next emitted line. No timers.
 */
export class ActivityDiagnosticLogger implements ActivityDiagnosticPort {
  static readonly windowMs = 1_000;
  static readonly maxLinesPerWindow = 10;
  /** Upper bound on remembered key/stage counts if a caller never clears its keys. */
  static readonly maxTrackedEntries = 2_000;

  private readonly lastCounts = new Map<string, number>();
  private windowStartedAt = Number.NEGATIVE_INFINITY;
  private linesInWindow = 0;
  private dropped = 0;

  constructor(
    private readonly sink: ActivityDiagnosticSink = Logging.background,
    private readonly clock: () => number = Date.now,
  ) {}

  spawnTaskKey(taskKey: string): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key || !this.changed('spawn', key, 0)) return;
    this.emit(`[activity-diag] spawn key=${ key }`);
  }

  runAction(taskKey: string, category: ActivityDiagnosticCategory, cumulativeCount: number): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key || !['request_start', 'tool_start', 'tool_end'].includes(category)) return;
    if (!Number.isSafeInteger(cumulativeCount) || cumulativeCount < 0) return;
    if (!this.changed('run', key, cumulativeCount)) return;
    this.emit(`[activity-diag] run key=${ key } event=${ category } count=${ cumulativeCount }`);
  }

  publishRow(taskKey: string, actionCount: number, snapshotVersion: number): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key || !Number.isSafeInteger(actionCount) || actionCount < 0 || !Number.isSafeInteger(snapshotVersion) || snapshotVersion < 0) return;
    if (!this.changed('publisher', key, actionCount)) return;
    this.emit(`[activity-diag] publisher key=${ key } actionCount=${ actionCount } version=${ snapshotVersion }`);
  }

  /** The task finished: forget everything remembered for its key. */
  clearTaskKey(taskKey: string): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key) return;
    for (const stage of ['spawn', 'run', 'publisher'] as const) this.lastCounts.delete(`${ stage }|${ key }`);
  }

  /** Test/inspection hook: number of remembered key/stage counts. */
  get trackedEntries(): number { return this.lastCounts.size }

  private changed(stage: ActivityDiagnosticStage, key: string, count: number): boolean {
    const entry = `${ stage }|${ key }`;
    if (this.lastCounts.get(entry) === count) return false;
    this.lastCounts.delete(entry);
    this.lastCounts.set(entry, count);
    for (const oldest of this.lastCounts.keys()) {
      if (this.lastCounts.size <= ActivityDiagnosticLogger.maxTrackedEntries) break;
      this.lastCounts.delete(oldest);
    }
    return true;
  }

  private emit(line: string): void {
    const now = this.clock();
    if (now - this.windowStartedAt >= ActivityDiagnosticLogger.windowMs) {
      this.windowStartedAt = now;
      this.linesInWindow = 0;
    }
    if (this.linesInWindow >= ActivityDiagnosticLogger.maxLinesPerWindow) {
      this.dropped++;
      return;
    }
    this.linesInWindow++;
    const summary = this.dropped ? ` dropped=${ this.dropped }` : '';
    this.dropped = 0;
    try { this.sink.debug(`${ line }${ summary }`) } catch { /* Diagnostics must never interrupt activity tracking. */ }
  }

  private static safeTaskKey(value: string): string | undefined {
    return typeof value === 'string' && value.length <= 192 && /^[A-Za-z0-9_.:-]+#\d+$/.test(value) ? value : undefined;
  }
}
