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

/** Collects one isolated tab host's cross-process open marks and emits one log line. */
export class TabOpenTelemetry {
  static readonly MAX_OPEN_MS = 15_000;
  private readonly opens = new Map<string, TabOpenRecord>();

  constructor(
    private readonly writeLine: (line: string) => void,
    private readonly now: () => number,
    private readonly schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout> = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    private readonly cancel: (handle: ReturnType<typeof setTimeout>) => void = handle => globalThis.clearTimeout(handle),
  ) {}

  start(tabId: string, shellStart: number): void {
    if (!tabId || this.opens.has(tabId)) return;
    const startedAt = Number.isFinite(shellStart) ? shellStart : this.now();
    const record: TabOpenRecord = {
      tabId,
      shellStart: startedAt,
      marks: { shellStart: startedAt },
    };
    this.opens.set(tabId, record);
    record.timeout = this.schedule(() => {
      if (this.opens.get(tabId) === record) this.finish(record, 'timeout');
    }, TabOpenTelemetry.MAX_OPEN_MS);
    (record.timeout as unknown as { unref?: () => void }).unref?.();
  }

  mark(tabId: string, mark: TabOpenTimingMark, timestamp = this.now()): void {
    const record = this.opens.get(tabId);
    if (!record || !Number.isFinite(timestamp) || record.marks[mark] !== undefined) return;
    record.marks[mark] = timestamp;
    if (TAB_OPEN_TIMING_MARKS.every(requiredMark => record.marks[requiredMark] !== undefined)) this.finish(record, 'complete');
  }

  forget(tabId: string): void {
    const record = this.opens.get(tabId);
    if (record) this.finish(record, 'incomplete');
  }

  private finish(record: TabOpenRecord, outcome: 'complete' | 'incomplete' | 'timeout'): void {
    if (record.timeout !== undefined) this.cancel(record.timeout);
    const markEntries = TAB_OPEN_TIMING_MARKS.flatMap(mark => {
      const timestamp = record.marks[mark];
      return timestamp === undefined ? [] : [[mark, timestamp] as const];
    });
    const marks = Object.fromEntries(markEntries);
    const deltasMs = Object.fromEntries(markEntries.map(([mark, timestamp]) => [mark, Math.round(timestamp - record.shellStart)]));
    this.writeLine(`[TabOpen] ${ JSON.stringify({ tabId: record.tabId, outcome, shellStart: record.shellStart, marks, deltasMs }) }`);
    this.opens.delete(record.tabId);
  }
}
