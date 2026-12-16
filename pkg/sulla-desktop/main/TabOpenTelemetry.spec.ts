// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { TabOpenTelemetry } from './TabOpenTelemetry';

import { TAB_OPEN_TIMING_MARKS } from '@pkg/shared/TabOpenTiming';
import type { ChatViewOnScreenReport, OnScreenFailure, OnScreenProbePhase } from '@pkg/window/ChatViewOnScreenProbe';

/** Deterministic schedule/cancel for the 15 s timeout and the 400/1500 ms rechecks. */
class Timers {
  now = 1_000;
  private timers = new Map<number, { at: number; callback: () => void }>();
  private next = 1;
  schedule = (callback: () => void, delayMs: number) => {
    const handle = this.next++;
    this.timers.set(handle, { at: this.now + delayMs, callback });
    return handle as any;
  };

  cancel = (handle: any) => { this.timers.delete(handle) };
  get pending() { return this.timers.size }
  advance(ms: number) {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].callback();
    }
    this.now = target;
  }
}

const report = (phase: OnScreenProbePhase, failure: OnScreenFailure | null, extra: Partial<ChatViewOnScreenReport> = {}): ChatViewOnScreenReport => ({
  phase,
  inChildList:   failure !== 'offscreen',
  childIndex:    failure === 'offscreen' ? -1 : 2,
  childCount:    3,
  topOfOrder:    failure !== 'offscreen',
  above:         [],
  bounds:        { x: 72, y: 40, width: 1000, height: 700 },
  nonZero:       true,
  contentSize:   { width: 1200, height: 800 },
  onWindow:      true,
  visible:       true,
  windowVisible: true,
  pixels:        failure === 'black'
    ? { status: 'captured', width: 64, height: 45, blackFraction: 1, avgColor: '#0a0e14', allBlack: true }
    : failure === 'unverified'
      ? { status: 'unavailable', reason: 'capture-timeout-1000ms' }
      : { status: 'captured', width: 64, height: 45, blackFraction: 0.05, avgColor: '#1e2430', allBlack: false },
  failure,
  ...extra,
});

const setup = (verdicts: (phase: OnScreenProbePhase) => ChatViewOnScreenReport | null | Promise<never>, withChecker = true) => {
  const timers = new Timers();
  const info: string[] = [];
  const warn: string[] = [];
  const check = vi.fn(async(_tabId: string, phase: OnScreenProbePhase) => verdicts(phase));
  const telemetry = new TabOpenTelemetry(line => info.push(line), () => timers.now, timers.schedule, timers.cancel, {
    ...(withChecker ? { onScreen: { check } } : {}),
    writeWarn: line => warn.push(line),
  });
  const parse = (lines: string[], tag = '[TabOpen] ') => lines.filter(line => line.startsWith(tag)).map(line => JSON.parse(line.slice(tag.length)));
  return { timers, info, warn, check, telemetry, opens: () => [...parse(info), ...parse(warn)], rechecks: () => parse(warn, '[TabOpenRecheck] ') };
};
const flush = () => new Promise(resolve => setImmediate(resolve));
const markAll = (telemetry: TabOpenTelemetry, tabId: string, timers: Timers) => {
  for (const mark of TAB_OPEN_TIMING_MARKS.slice(1)) {
    timers.now += 10;
    telemetry.mark(tabId, mark);
  }
};

// Story S5: [TabOpen] logs complete only with a passing on-screen probe; black/offscreen at warn
// Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
describe('TabOpenTelemetry on-screen outcome', () => {
  // Catches: complete logged without the probe passing
  it('logs one complete [TabOpen] at info only after the probe passes at firstChatPaint', async() => {
    // risk: data accuracy — telemetry claims a tab is visible
    const { telemetry, timers, info, warn, check, opens } = setup(phase => report(phase, null));
    telemetry.start('tab-1', timers.now, 'new');
    markAll(telemetry, 'tab-1', timers);
    expect(check).toHaveBeenCalledExactlyOnceWith('tab-1', 'firstChatPaint');
    await flush();

    expect(warn).toEqual([]);
    expect(info).toHaveLength(1);
    expect(opens()[0]).toMatchObject({
      tabId: 'tab-1', outcome: 'complete', reason: 'new',
      onScreen: { phase: 'firstChatPaint', inList: true, top: true, nonZero: true, bounds: '1000x700@72,40', pixels: 'captured', black: 0.05, failure: null },
    });
    expect(opens()[0].deltasMs).toMatchObject({ shellStart: 0, attached: 40, firstChatPaint: 80 });
  });

  // Catches: a black or offscreen view logged as complete or at info level
  it.each([
    ['black', { black: 1, avg: '#0a0e14', pixels: 'captured' }],
    ['offscreen', { inList: false, top: false, index: '-1/3' }],
    ['unverified', { pixels: 'unavailable:capture-timeout-1000ms', black: null }],
  ] as const)('logs a %s view as a failure outcome at warn', async(failure, fields) => {
    // risk: data accuracy — black tab must be visible in logs
    const { telemetry, timers, info, warn, opens } = setup(phase => report(phase, failure));
    telemetry.start('tab-2', timers.now, 'recreate');
    markAll(telemetry, 'tab-2', timers);
    await flush();

    expect(info).toEqual([]);
    expect(warn).toHaveLength(1);
    expect(opens()[0]).toMatchObject({ outcome: failure, reason: 'recreate', onScreen: { ...fields, failure } });
  });

  it('logs unverified with the error when the probe itself throws', async() => {
    // risk: data accuracy — probe crash never reads as complete
    const { telemetry, timers, warn, opens } = setup(() => Promise.reject(new Error('boom')));
    telemetry.start('tab-3', timers.now);
    markAll(telemetry, 'tab-3', timers);
    await flush();
    expect(warn).toHaveLength(1);
    expect(opens()[0]).toMatchObject({ outcome: 'unverified', detail: 'probe-error: boom' });
  });

  it('logs incomplete (not a failure) when the tab was hidden before it could be checked', async() => {
    // risk: data accuracy — switching away is not a black tab
    const { telemetry, timers, info, warn, opens } = setup(phase => report(phase, 'hidden'));
    telemetry.start('tab-4', timers.now);
    markAll(telemetry, 'tab-4', timers);
    await flush();
    expect(warn).toEqual([]);
    expect(info).toHaveLength(1);
    expect(opens()[0]).toMatchObject({ outcome: 'incomplete', detail: 'hidden-before-check' });
  });

  // Story S5: reshow judged at recheck, after a frame can be presented
  // Catches: a re-shown view judged on the attach tick (before any frame) or never judged
  it('judges a reshow at the 400 ms recheck, not on attach', async() => {
    // risk: data accuracy — reshow verdict timing
    const { telemetry, timers, check, opens, warn } = setup(phase => report(phase, phase === 'recheck400' ? 'black' : null));
    telemetry.start('tab-5', timers.now, 'reshow');
    timers.now += 5;
    telemetry.mark('tab-5', 'attached');
    await flush();
    expect(check).not.toHaveBeenCalled();
    expect(opens()).toEqual([]);

    timers.advance(400);
    await flush();
    expect(check).toHaveBeenCalledExactlyOnceWith('tab-5', 'recheck400');
    expect(warn).toHaveLength(1);
    expect(opens()[0]).toMatchObject({ outcome: 'black', reason: 'reshow', onScreen: { phase: 'recheck400' } });
  });

  // Catches: a view that paints first then goes black after attach staying unreported
  it('writes [TabOpenRecheck] when a completed tab turns black at a later recheck, keeping one [TabOpen] line', async() => {
    // risk: data accuracy — late black frames
    const { telemetry, timers, opens, rechecks } = setup(phase => report(phase, phase === 'recheck1500' ? 'black' : null));
    telemetry.start('tab-6', timers.now, 'new');
    markAll(telemetry, 'tab-6', timers);
    await flush();
    timers.advance(1_500);
    await flush();

    expect(opens()).toHaveLength(1);
    expect(opens()[0].outcome).toBe('complete');
    expect(rechecks()).toEqual([expect.objectContaining({ tabId: 'tab-6', outcome: 'black', reason: 'new', firstOutcome: 'complete', onScreen: expect.objectContaining({ phase: 'recheck1500' }) })]);
  });

  it('folds rechecks that run while the open is pending into its single line', async() => {
    // risk: data accuracy — recheck evidence attached to the right open
    const { telemetry, timers, opens } = setup(phase => report(phase, phase === 'recheck400' ? 'offscreen' : null));
    telemetry.start('tab-7', timers.now, 'new');
    for (const mark of ['viewCreated', 'loadURLStart', 'didFinishLoad', 'attached'] as const) telemetry.mark('tab-7', mark);
    timers.advance(400);
    await flush();
    for (const mark of ['rendererEntryStart', 'vueMounted', 'firstContentFrame', 'firstChatPaint'] as const) telemetry.mark('tab-7', mark);
    await flush();
    expect(opens()).toHaveLength(1);
    expect(opens()[0]).toMatchObject({ outcome: 'complete', rechecks: [expect.objectContaining({ phase: 'recheck400', failure: 'offscreen' })] });
  });

  // Catches: timers left running or a second line for a forgotten/timed-out open
  it('forget logs incomplete and cancels the rechecks; an unfinished open times out after 15 s', async() => {
    // risk: data accuracy — one line per open; no stray probes
    const { telemetry, timers, check, opens } = setup(phase => report(phase, null));
    telemetry.start('tab-8', timers.now);
    telemetry.mark('tab-8', 'attached');
    telemetry.forget('tab-8');
    timers.advance(2_000);
    await flush();
    expect(check).not.toHaveBeenCalled();
    expect(timers.pending).toBe(0);
    expect(opens()).toEqual([expect.objectContaining({ tabId: 'tab-8', outcome: 'incomplete' })]);

    telemetry.start('tab-9', timers.now);
    timers.advance(TabOpenTelemetry.MAX_OPEN_MS);
    expect(opens().at(-1)).toMatchObject({ tabId: 'tab-9', outcome: 'timeout' });
  });

  it('ignores a second start for an open tab so its reason is not overwritten', () => {
    // risk: data accuracy — reason new|recreate|reshow
    const { telemetry, timers, opens } = setup(phase => report(phase, null), false);
    telemetry.start('tab-10', timers.now, 'recreate');
    telemetry.start('tab-10', timers.now, 'reshow');
    markAll(telemetry, 'tab-10', timers);
    expect(opens()).toEqual([expect.objectContaining({ outcome: 'complete', reason: 'recreate' })]);
  });
});
