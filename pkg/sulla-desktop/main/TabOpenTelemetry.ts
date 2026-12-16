// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TAB_OPEN_TIMING_MARKS, type TabOpenTimingMark } from '@pkg/shared/TabOpenTiming';
import type { ChatViewOnScreenReport, OnScreenProbePhase } from '@pkg/window/ChatViewOnScreenProbe';

/** Why a chat tab is being revealed: a first view, a replacement view, or an already-alive hidden view shown again. */
export type TabRevealReason = 'new' | 'recreate' | 'reshow';

export type TabOpenOutcome = 'complete' | 'offscreen' | 'black' | 'unverified' | 'incomplete' | 'timeout';

/** Proves (or disproves) that the tab's view is on screen. Null means the tab can no longer be checked. */
export interface TabOnScreenChecker {
  check(tabId: string, phase: OnScreenProbePhase): Promise<ChatViewOnScreenReport | null>;
}

export interface TabOpenTelemetryOptions {
  onScreen?: TabOnScreenChecker;
  /** Failure outcomes (offscreen, black, unverified) are written here. Defaults to writeLine. */
  writeWarn?: (line: string) => void;
}

type OnScreenSummary = Record<string, unknown>;

interface TabOpenRecord {
  tabId: string;
  shellStart: number;
  reason: TabRevealReason;
  marks: Partial<Record<TabOpenTimingMark, number>>;
  timeout?: ReturnType<typeof setTimeout>;
  recheckTimers: ReturnType<typeof setTimeout>[];
  rechecks: OnScreenSummary[];
  verifying: boolean;
  /** Judge at the first recheck: attach was the last step, so no frame may have been presented yet. */
  judgeOnRecheck: boolean;
  recheckRan: boolean;
  outcome?: TabOpenOutcome;
}

/**
 * Collects one isolated tab host's cross-process open marks and emits one log line.
 * With an on-screen checker, `complete` additionally requires proof that the view is
 * attached, on top, sized inside the window and not painting only black/startup background.
 */
export class TabOpenTelemetry {
  static readonly MAX_OPEN_MS = 15_000;
  /** An already-alive view never repaints its first chat frame, so a reshow is judged on attach. */
  static readonly RESHOW_REQUIRED_MARKS: readonly TabOpenTimingMark[] = ['shellStart', 'attached'];
  static readonly RECHECKS: readonly (readonly [number, OnScreenProbePhase])[] = [[400, 'recheck400'], [1_500, 'recheck1500']];
  private readonly opens = new Map<string, TabOpenRecord>();
  private readonly onScreen?: TabOnScreenChecker;
  private readonly writeWarn: (line: string) => void;

  constructor(
    private readonly writeLine: (line: string) => void,
    private readonly now: () => number,
    private readonly schedule: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout> = (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    private readonly cancel: (handle: ReturnType<typeof setTimeout>) => void = handle => globalThis.clearTimeout(handle),
    options: TabOpenTelemetryOptions = {},
  ) {
    this.onScreen = options.onScreen;
    this.writeWarn = options.writeWarn ?? writeLine;
  }

  start(tabId: string, shellStart: number, reason: TabRevealReason = 'new'): void {
    if (!tabId || this.opens.has(tabId)) return;
    const startedAt = Number.isFinite(shellStart) ? shellStart : this.now();
    const record: TabOpenRecord = {
      tabId,
      shellStart:    startedAt,
      reason,
      marks:         { shellStart: startedAt },
      recheckTimers: [],
      rechecks:      [],
      verifying:     false,
      judgeOnRecheck: reason === 'reshow',
      recheckRan:     false,
    };
    this.opens.set(tabId, record);
    record.timeout = this.schedule(() => {
      if (this.opens.get(tabId) === record) this.finish(record, 'timeout');
    }, TabOpenTelemetry.MAX_OPEN_MS);
    this.unref(record.timeout);
  }

  mark(tabId: string, mark: TabOpenTimingMark, timestamp = this.now()): void {
    const record = this.opens.get(tabId);
    if (!record || !Number.isFinite(timestamp) || record.marks[mark] !== undefined) return;
    record.marks[mark] = timestamp;
    if (mark === 'attached') {
      if (record.marks.firstChatPaint !== undefined) record.judgeOnRecheck = true;
      this.scheduleRechecks(record);
    }
    // Judged by the first recheck, after a frame can be presented, unless that recheck already ran.
    if (record.judgeOnRecheck && !record.recheckRan && this.onScreen) return;
    if (this.requiredMarks(record).every(requiredMark => record.marks[requiredMark] !== undefined)) {
      this.verify(record, record.reason === 'reshow' ? 'attached' : 'firstChatPaint');
    }
  }

  forget(tabId: string): void {
    const record = this.opens.get(tabId);
    if (record) this.finish(record, 'incomplete');
  }

  private requiredMarks(record: TabOpenRecord): readonly TabOpenTimingMark[] {
    return record.reason === 'reshow' ? TabOpenTelemetry.RESHOW_REQUIRED_MARKS : TAB_OPEN_TIMING_MARKS;
  }

  private verify(record: TabOpenRecord, phase: OnScreenProbePhase): void {
    if (!this.onScreen) {
      this.finish(record, 'complete');
      return;
    }
    if (record.verifying) return;
    record.verifying = true;
    this.onScreen.check(record.tabId, phase).then(report => {
      if (this.opens.get(record.tabId) !== record) return;
      if (!report || report.failure === 'hidden') {
        this.finish(record, 'incomplete', report, 'hidden-before-check');
        return;
      }
      this.finish(record, report.failure ?? 'complete', report);
    }, error => {
      if (this.opens.get(record.tabId) !== record) return;
      this.finish(record, 'unverified', null, `probe-error: ${ error instanceof Error ? error.message : String(error) }`);
    });
  }

  private scheduleRechecks(record: TabOpenRecord): void {
    if (!this.onScreen) return;
    for (const [delayMs, phase] of TabOpenTelemetry.RECHECKS) {
      const handle = this.schedule(() => this.recheck(record, phase), delayMs);
      this.unref(handle);
      record.recheckTimers.push(handle);
    }
  }

  /**
   * While the record is open a recheck is folded into its final line (or, for a reshow or
   * a view whose first paint happened before attach, the first one decides it). After a
   * finish, a later black/offscreen frame is reported on its own [TabOpenRecheck] line so
   * one open still writes exactly one [TabOpen] line.
   */
  private recheck(record: TabOpenRecord, phase: OnScreenProbePhase): void {
    const checker = this.onScreen;
    if (!checker) return;
    const open = this.opens.get(record.tabId) === record;
    if (open) record.recheckRan = true;
    if (open && record.judgeOnRecheck && !record.verifying
      && this.requiredMarks(record).every(requiredMark => record.marks[requiredMark] !== undefined)) {
      this.verify(record, phase);
      return;
    }
    if (!open && (record.outcome === undefined || record.outcome === 'incomplete' || record.outcome === 'timeout')) return;
    checker.check(record.tabId, phase).then(report => {
      if (!report || report.failure === 'hidden') return;
      if (this.opens.get(record.tabId) === record) {
        record.rechecks.push(this.summarize(report));
        return;
      }
      if (report.failure === 'offscreen' || report.failure === 'black') {
        this.writeWarn(`[TabOpenRecheck] ${ JSON.stringify({
          tabId: record.tabId, outcome: report.failure, reason: record.reason, firstOutcome: record.outcome,
          sinceShellStartMs: Math.round(this.now() - record.shellStart), onScreen: this.summarize(report),
        }) }`);
      }
    }, () => { /* a failed recheck never affects the tab */ });
  }

  private finish(record: TabOpenRecord, outcome: TabOpenOutcome, report?: ChatViewOnScreenReport | null, detail?: string): void {
    if (record.timeout !== undefined) this.cancel(record.timeout);
    if (outcome === 'incomplete' || outcome === 'timeout') {
      for (const handle of record.recheckTimers) this.cancel(handle);
      record.recheckTimers = [];
    }
    record.outcome = outcome;
    const markEntries = TAB_OPEN_TIMING_MARKS.flatMap(mark => {
      const timestamp = record.marks[mark];
      return timestamp === undefined ? [] : [[mark, timestamp] as const];
    });
    const marks = Object.fromEntries(markEntries);
    const deltasMs = Object.fromEntries(markEntries.map(([mark, timestamp]) => [mark, Math.round(timestamp - record.shellStart)]));
    const payload: Record<string, unknown> = { tabId: record.tabId, outcome, reason: record.reason, shellStart: record.shellStart, marks, deltasMs };
    if (report) payload.onScreen = this.summarize(report);
    if (record.rechecks.length) payload.rechecks = record.rechecks;
    if (detail) payload.detail = detail;
    const line = `[TabOpen] ${ JSON.stringify(payload) }`;
    if (outcome === 'offscreen' || outcome === 'black' || outcome === 'unverified') this.writeWarn(line);
    else this.writeLine(line);
    this.opens.delete(record.tabId);
  }

  private summarize(report: ChatViewOnScreenReport): OnScreenSummary {
    const { bounds, pixels } = report;
    return {
      phase:         report.phase,
      inList:        report.inChildList,
      index:         `${ report.childIndex }/${ report.childCount }`,
      top:           report.topOfOrder,
      above:         report.above,
      bounds:        bounds ? `${ bounds.width }x${ bounds.height }@${ bounds.x },${ bounds.y }` : null,
      nonZero:       report.nonZero,
      window:        report.contentSize ? `${ report.contentSize.width }x${ report.contentSize.height }` : null,
      onWindow:      report.onWindow,
      visible:       report.visible,
      windowVisible: report.windowVisible,
      pixels:        pixels.status === 'captured' ? 'captured' : `${ pixels.status }:${ pixels.reason }`,
      black:         pixels.status === 'captured' ? pixels.blackFraction : null,
      avg:           pixels.status === 'captured' ? pixels.avgColor : null,
      failure:       report.failure,
    };
  }

  private unref(handle: ReturnType<typeof setTimeout> | undefined): void {
    (handle as unknown as { unref?: () => void } | undefined)?.unref?.();
  }
}
