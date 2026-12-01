// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/logging', () => ({ default: { perf: { log: () => undefined } } }));

import { EventLoopLagMonitor, type LagHistogram, type LagMonitorTimers } from '@pkg/main/eventLoopLagMonitor';
import { DarwinSysctlSleepWindowSource, SystemSleepStallClassifier, type SystemSleepWindow } from '@pkg/main/power/SystemSleepStallClassifier';

/** Fixed timestamps taken from the iMac's 2026-12-01 perf.log / pmset -g log pair. */
const T0 = Date.parse('2026-12-01T00:55:53.000Z');

class FakeHistogram implements LagHistogram {
  max = 0;
  enable(): void {}
  reset(): void { this.max = 0 }
  percentile(): number { return 21e6 }
}

class ManualTimers implements LagMonitorTimers {
  readonly callbacks: Array<() => void> = [];
  setInterval(callback: () => void): unknown { this.callbacks.push(callback); return this.callbacks.length }
  clearInterval(): void {}
}

class FakeSleepSource {
  window: SystemSleepWindow | null = null;
  async lastSleepWindow(): Promise<SystemSleepWindow | null> { return this.window }
}

function harness() {
  const clock = { now: T0 };
  const histogram = new FakeHistogram();
  const sleep = new FakeSleepSource();
  const lines: string[] = [];
  const monitor = new EventLoopLagMonitor({
    createHistogram: () => histogram,
    classifier:      new SystemSleepStallClassifier(sleep),
    log:             { log: line => lines.push(line) },
    now:             () => clock.now,
    timers:          new ManualTimers(),
  });

  monitor.start();

  return { clock, histogram, sleep, lines, monitor };
}

describe('main-process stall attribution', () => {
  it('reports a Maintenance Sleep as system sleep, not main-thread lag, and tells sleep listeners once', async() => {
    // risk: data accuracy — the iMac's 62.9 s "EventLoopLag" was a 66 s macOS sleep; misreading it sent a team hunting a JS blocker that did not exist.
    const { clock, histogram, sleep, lines, monitor } = harness();
    const woke = vi.fn();

    monitor.onSystemSleep(woke);
    clock.now = T0 + 1_000;
    monitor.tick();
    sleep.window = { sleptAtMs: T0 + 1_400, wokeAtMs: T0 + 67_400 };
    clock.now = T0 + 67_900;
    histogram.max = 62_915e6;

    await monitor.report();

    expect(lines.find(line => line.startsWith('[MainStall]'))).toContain('cause=system-sleep sleptMs=66000');
    expect(lines.find(line => line.startsWith('[EventLoopLag]'))).toMatch(/maxMs=62915 sleepStalls=1 sleptMs=66000 maxAwakeStallMs=0$/);
    expect(woke).toHaveBeenCalledTimes(1);
    expect(woke.mock.calls[0][0]).toMatchObject({ cause: 'system-sleep', sleptMs: 66_000 });
  });

  it('reports a stall with no overlapping sleep as a real main-thread block and wakes nobody', async() => {
    // risk: data accuracy — a genuine 5 s JavaScript block must still be visible after sleeps are filtered out.
    const { clock, histogram, sleep, lines, monitor } = harness();
    const woke = vi.fn();

    monitor.onSystemSleep(woke);
    sleep.window = { sleptAtMs: T0 - 600_000, wokeAtMs: T0 - 550_000 };
    clock.now = T0 + 6_000;
    monitor.tick();
    histogram.max = 5_000e6;

    await monitor.report();

    expect(lines.find(line => line.startsWith('[MainStall]'))).toContain('gapMs=5000 cause=main-thread sleptMs=0');
    expect(lines.find(line => line.startsWith('[EventLoopLag]'))).toMatch(/sleepStalls=0 sleptMs=0 maxAwakeStallMs=5000$/);
    expect(woke).not.toHaveBeenCalled();
  });

  it('ignores short gaps and stays quiet for calm windows', async() => {
    // risk: data accuracy — normal timer jitter must not be logged as a stall or trigger guest clock resyncs.
    const { clock, histogram, lines, monitor } = harness();

    clock.now = T0 + 2_900;
    monitor.tick();
    histogram.max = 50e6;
    await monitor.report();

    expect(lines).toEqual([]);
  });

  it('reads the kernel sleep window from sysctl output and only on macOS', async() => {
    // risk: data accuracy — a mis-parsed sleep window would mislabel every stall.
    const output = '{ sec = 1796087366, usec = 227705 } Mon Nov 30 17:09:26 2026\n{ sec = 1796087370, usec = 23 } Mon Nov 30 17:09:30 2026\n';
    const run = vi.fn(async() => output);

    await expect(new DarwinSysctlSleepWindowSource('darwin', run).lastSleepWindow()).resolves.toEqual({ sleptAtMs: 1_796_087_366_227, wokeAtMs: 1_796_087_370_000 });
    expect(run).toHaveBeenCalledWith('/usr/sbin/sysctl', ['-n', 'kern.sleeptime', 'kern.waketime']);
    await expect(new DarwinSysctlSleepWindowSource('linux', run).lastSleepWindow()).resolves.toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    await expect(new DarwinSysctlSleepWindowSource('darwin', async() => { throw new Error('denied') }).lastSleepWindow()).resolves.toBeNull();
    expect(DarwinSysctlSleepWindowSource.parse('garbage')).toBeNull();
  });
});
