// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TAB_OPEN_TIMING_MARKS, type TabOpenTimingMark } from '@pkg/shared/TabOpenTiming';

interface TabOpenRecord {
  tabId: string;
  shellStart: number;
  marks: Partial<Record<TabOpenTimingMark, number>>;
  timeout?: ReturnType<typeof setTimeout>;
}

type TabOpenOutcome = 'complete' | 'incomplete' | 'timeout' | 'late-complete';

/** Marks that, once both arrive after a timeout, show the slow tab did attach and paint. */
const LATE_COMPLETION_MARKS = ['attached', 'firstChatPaint'] as const satisfies readonly TabOpenTimingMark[];

/**
 * Collects one isolated tab host's cross-process open marks and emits one log line.
 * A timed-out open keeps collecting marks for LATE_RETENTION_MS and logs one extra
 * `late-complete` line when it finally attaches and paints.
 */
export class TabOpenTelemetry {
  static readonly MAX_OPEN_MS = 15_000;
  static readonly LATE_RETENTION_MS = 5 * 60_000;
  private readonly opens = new Map<string, TabOpenRecord>();
  private readonly lateOpens = new Map<string, TabOpenRecord>();

  constructor(
    private readonly writeLine: (line: string) => void,
    private readonly now: () => number,
    private readonly schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout> = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    private readonly cancel: (handle: ReturnType<typeof setTimeout>) => void = handle => globalThis.clearTimeout(handle),
  ) {}

  start(tabId: string, shellStart: number): void {
    if (!tabId || this.opens.has(tabId)) return;
    // A fresh open supersedes a still-pending late record for the same tab.
    this.dropLate(tabId);
    const startedAt = Number.isFinite(shellStart) ? shellStart : this.now();
    const record: TabOpenRecord = {
      tabId,
      shellStart: startedAt,
      marks: { shellStart: startedAt },
    };
    this.opens.set(tabId, record);
    record.timeout = this.scheduleUnref(() => {
      if (this.opens.get(tabId) === record) this.timeOut(record);
    }, TabOpenTelemetry.MAX_OPEN_MS);
  }

  mark(tabId: string, mark: TabOpenTimingMark, timestamp = this.now()): void {
    if (!Number.isFinite(timestamp)) return;
    const record = this.opens.get(tabId);
    if (record) {
      if (record.marks[mark] !== undefined) return;
      record.marks[mark] = timestamp;
      if (TAB_OPEN_TIMING_MARKS.every(requiredMark => record.marks[requiredMark] !== undefined)) this.finish(record, 'complete');

      return;
    }
    const late = this.lateOpens.get(tabId);
    if (!late || late.marks[mark] !== undefined) return;
    late.marks[mark] = timestamp;
    if (this.reachedLateCompletion(late)) {
      this.dropLate(tabId);
      this.writeRecord(late, 'late-complete');
    }
  }

  forget(tabId: string): void {
    this.dropLate(tabId);
    const record = this.opens.get(tabId);
    if (record) this.finish(record, 'incomplete');
  }

  private timeOut(record: TabOpenRecord): void {
    this.finish(record, 'timeout');
    // Nothing late left to report when the tab had already attached and painted.
    if (this.reachedLateCompletion(record)) return;
    record.timeout = this.scheduleUnref(() => {
      if (this.lateOpens.get(record.tabId) === record) this.lateOpens.delete(record.tabId);
    }, TabOpenTelemetry.LATE_RETENTION_MS);
    this.lateOpens.set(record.tabId, record);
  }

  private reachedLateCompletion(record: TabOpenRecord): boolean {
    return LATE_COMPLETION_MARKS.every(mark => record.marks[mark] !== undefined);
  }

  private dropLate(tabId: string): void {
    const late = this.lateOpens.get(tabId);
    if (!late) return;
    if (late.timeout !== undefined) this.cancel(late.timeout);
    this.lateOpens.delete(tabId);
  }

  private finish(record: TabOpenRecord, outcome: Exclude<TabOpenOutcome, 'late-complete'>): void {
    if (record.timeout !== undefined) this.cancel(record.timeout);
    record.timeout = undefined;
    this.opens.delete(record.tabId);
    this.writeRecord(record, outcome);
  }

  private writeRecord(record: TabOpenRecord, outcome: TabOpenOutcome): void {
    const markEntries = TAB_OPEN_TIMING_MARKS.flatMap(mark => {
      const timestamp = record.marks[mark];
      return timestamp === undefined ? [] : [[mark, timestamp] as const];
    });
    const marks = Object.fromEntries(markEntries);
    const deltasMs = Object.fromEntries(markEntries.map(([mark, timestamp]) => [mark, Math.round(timestamp - record.shellStart)]));
    this.writeLine(`[TabOpen] ${ JSON.stringify({ tabId: record.tabId, outcome, shellStart: record.shellStart, marks, deltasMs }) }`);
  }

  private scheduleUnref(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const handle = this.schedule(callback, delayMs);
    (handle as unknown as { unref?: () => void }).unref?.();

    return handle;
  }
}
