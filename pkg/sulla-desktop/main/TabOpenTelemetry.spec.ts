// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: Jonathon sees the chat he had open as soon as Sulla starts (2026-12-15), and new chat
//        tabs open fast and show the chat (2026-12-14). [TabOpen] is how we prove it on his Mac.
// Catches: a slow tab that did show later being logged only as `timeout` (false "blank pane"),
//          duplicate or stray late lines, and leaked records.

import { beforeEach, describe, expect, it } from 'vitest';

import { TabOpenTelemetry } from './TabOpenTelemetry';

import { TAB_OPEN_TIMING_MARKS } from '@pkg/shared/TabOpenTiming';

/** A deterministic clock plus timer queue standing in for Date.now/setTimeout. */
class FakeTimers {
  now = 1_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();
  readonly schedule = (callback: () => void, delayMs: number): any => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + delayMs, callback });

    return { id, unref: () => undefined };
  };

  readonly cancel = (handle: any): void => { this.timers.delete(handle.id); };
  get pending(): number { return this.timers.size; }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, timer]) => timer.at <= target).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
  }
}

describe('TabOpenTelemetry', () => {
  let timers: FakeTimers;
  let lines: string[];
  let telemetry: TabOpenTelemetry;
  const records = () => lines.map(line => {
    expect(line.startsWith('[TabOpen] ')).toBe(true);

    return JSON.parse(line.slice('[TabOpen] '.length));
  });
  const outcomes = () => records().map(record => record.outcome);

  beforeEach(() => {
    timers = new FakeTimers();
    lines = [];
    telemetry = new TabOpenTelemetry(line => lines.push(line), () => timers.now, timers.schedule, timers.cancel);
  });

  it('logs one complete line when every mark arrives, and nothing late afterwards', () => {
    // risk: normal open telemetry regresses or double-logs
    telemetry.start('tab', 1_000);
    for (const mark of TAB_OPEN_TIMING_MARKS.slice(1)) telemetry.mark('tab', mark, 1_100);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS + TabOpenTelemetry.LATE_RETENTION_MS);
    telemetry.mark('tab', 'attached', 99_000);

    expect(outcomes()).toEqual(['complete']);
    expect(records()[0].deltasMs.attached).toBe(100);
    expect(timers.pending).toBe(0);
  });

  it('a timeout followed by attached + firstChatPaint logs exactly one late-complete line', () => {
    // risk: a chat that showed at +21 s is reported only as a 15 s timeout
    telemetry.start('tab', 1_000);
    telemetry.mark('tab', 'didFinishLoad', 1_440);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);
    expect(outcomes()).toEqual(['timeout']);

    timers.advance(6_500);
    telemetry.mark('tab', 'attached');
    expect(outcomes()).toEqual(['timeout']);
    telemetry.mark('tab', 'firstChatPaint', timers.now + 80);
    telemetry.mark('tab', 'firstChatPaint', timers.now + 90);
    telemetry.mark('tab', 'vueMounted');

    expect(outcomes()).toEqual(['timeout', 'late-complete']);
    const late = records()[1];
    expect(late.tabId).toBe('tab');
    expect(late.deltasMs).toMatchObject({ didFinishLoad: 440, attached: 21_500, firstChatPaint: 21_580 });
    expect(timers.pending).toBe(0);
  });

  it('the late record expires after 5 minutes', () => {
    // risk: a mark long after close is misread as a late launch; records leak
    telemetry.start('tab', 1_000);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS + TabOpenTelemetry.LATE_RETENTION_MS - 1);
    telemetry.mark('tab', 'attached');
    timers.advance(1);
    telemetry.mark('tab', 'firstChatPaint');

    expect(outcomes()).toEqual(['timeout']);
    expect(timers.pending).toBe(0);
  });

  it('still reports a late completion just inside the 5 minute window', () => {
    // risk: the retention window is shorter than documented
    telemetry.start('tab', 1_000);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS + TabOpenTelemetry.LATE_RETENTION_MS - 1);
    telemetry.mark('tab', 'attached');
    telemetry.mark('tab', 'firstChatPaint');

    expect(outcomes()).toEqual(['timeout', 'late-complete']);
  });

  it('forget() drops the late record', () => {
    // risk: a closed tab later logs a bogus late-complete
    telemetry.start('tab', 1_000);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);
    telemetry.forget('tab');
    telemetry.mark('tab', 'attached');
    telemetry.mark('tab', 'firstChatPaint');

    expect(outcomes()).toEqual(['timeout']);
    expect(timers.pending).toBe(0);
  });

  it('start() of a fresh open drops the late record of the previous one', () => {
    // risk: marks of a reopened tab complete the old timed-out record instead of the new open
    telemetry.start('tab', 1_000);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);
    telemetry.start('tab', timers.now);
    telemetry.mark('tab', 'attached');
    telemetry.mark('tab', 'firstChatPaint');
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);

    expect(outcomes()).toEqual(['timeout', 'timeout']);
    expect(records()[1].shellStart).toBe(1_000 + TabOpenTelemetry.MAX_OPEN_MS);
  });

  it('keeps no late record when attached and firstChatPaint both arrived before the timeout', () => {
    // risk: a duplicate late line, or a 5 minute leak, for tabs that already showed
    telemetry.start('tab', 1_000);
    telemetry.mark('tab', 'attached', 1_200);
    telemetry.mark('tab', 'firstChatPaint', 1_300);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);
    telemetry.mark('tab', 'vueMounted');
    telemetry.mark('tab', 'firstContentFrame');

    expect(outcomes()).toEqual(['timeout']);
    expect(timers.pending).toBe(0);
  });

  it('keeps tabs separate', () => {
    // risk: one tab's late marks complete another tab's record
    telemetry.start('a', 1_000);
    telemetry.start('b', 1_000);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);
    telemetry.mark('a', 'attached');
    telemetry.mark('b', 'firstChatPaint');

    expect(outcomes()).toEqual(['timeout', 'timeout']);
  });
});
