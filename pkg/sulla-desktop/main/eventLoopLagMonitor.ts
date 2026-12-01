// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { monitorEventLoopDelay } from 'perf_hooks';

import { DarwinSysctlSleepWindowSource, SystemSleepStallClassifier, type ClassifiedMainStall } from '@pkg/main/power/SystemSleepStallClassifier';
import Logging from '@pkg/utils/logging';

export interface LagHistogram {
  readonly max: number;
  enable(): void;
  reset(): void;
  percentile(percentile: number): number;
}

export interface LagMonitorTimers {
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface EventLoopLagMonitorDeps {
  createHistogram: () => LagHistogram;
  classifier: Pick<SystemSleepStallClassifier, 'classify'>;
  log: { log(line: string): void };
  now: () => number;
  timers: LagMonitorTimers;
}

export type SystemSleepListener = (stall: ClassifiedMainStall) => void;

interface WindowStallStats {
  sleepStalls: number;
  sleptMs: number;
  maxAwakeStallMs: number;
}

/**
 * Logs main-process event-loop delay to perf.log once a minute when the worst
 * stall crossed REPORT_THRESHOLD_MS, and says what caused each long stall.
 *
 * Node's loop clock keeps counting while macOS sleeps, and Electron's
 * powerMonitor misses Maintenance Sleep / DarkWake cycles, so an unattended
 * Mac's 30-70 s sleeps used to show up here as main-thread lag. A 1 s ticker
 * now catches every stall of STALL_MS or more and checks it against the
 * kernel's last sleep window: `[MainStall] cause=system-sleep|main-thread`.
 * Listeners hear about sleeps powerMonitor never reported (guest clock resync).
 */
export class EventLoopLagMonitor {
  static readonly REPORT_THRESHOLD_MS = 100;
  static readonly WINDOW_MS = 60_000;
  static readonly TICK_MS = 1_000;
  static readonly STALL_MS = 2_000;

  private histogram: LagHistogram | null = null;
  private reportTimer: unknown = null;
  private tickTimer: unknown = null;
  private lastTickMs = 0;
  private stats: WindowStallStats = EventLoopLagMonitor.emptyStats();
  private readonly pending = new Set<Promise<void>>();
  private readonly sleepListeners = new Set<SystemSleepListener>();

  constructor(private readonly deps: EventLoopLagMonitorDeps) {}

  get running(): boolean {
    return this.histogram !== null;
  }

  start(): void {
    if (this.histogram) return;
    this.histogram = this.deps.createHistogram();
    this.histogram.enable();
    this.lastTickMs = this.deps.now();
    this.tickTimer = this.deps.timers.setInterval(() => this.tick(), EventLoopLagMonitor.TICK_MS);
    this.reportTimer = this.deps.timers.setInterval(() => { void this.report() }, EventLoopLagMonitor.WINDOW_MS);
  }

  stop(): void {
    if (!this.histogram) return;
    this.deps.timers.clearInterval(this.tickTimer);
    this.deps.timers.clearInterval(this.reportTimer);
    this.tickTimer = this.reportTimer = this.histogram = null;
  }

  /** Called with every stall the kernel says was spent asleep. */
  onSystemSleep(listener: SystemSleepListener): () => void {
    this.sleepListeners.add(listener);

    return () => { this.sleepListeners.delete(listener) };
  }

  /** Detects a stall since the previous tick and classifies it in the background. */
  tick(): void {
    const now = this.deps.now();
    const previous = this.lastTickMs;
    const gapMs = now - previous - EventLoopLagMonitor.TICK_MS;

    this.lastTickMs = now;
    if (gapMs < EventLoopLagMonitor.STALL_MS) return;

    const classified = this.deps.classifier.classify(previous, now, gapMs)
      .then(stall => this.record(stall))
      .catch(() => this.record({ startMs: previous, endMs: now, gapMs, cause: 'main-thread', sleptMs: 0 }));
    const tracked = classified.finally(() => { this.pending.delete(tracked) });

    this.pending.add(tracked);
  }

  /** Writes one window line. Stalls that ended before the report are classified first. */
  async report(): Promise<void> {
    const histogram = this.histogram;

    if (!histogram) return;
    // After a sleep both timers fire at once; catch the stall before this window closes.
    this.tick();
    const maxMs = histogram.max / 1e6;
    const p50 = (histogram.percentile(50) / 1e6).toFixed(0);
    const p99 = (histogram.percentile(99) / 1e6).toFixed(0);

    histogram.reset();
    await Promise.allSettled([...this.pending]);
    const stats = this.stats;

    this.stats = EventLoopLagMonitor.emptyStats();
    if (maxMs < EventLoopLagMonitor.REPORT_THRESHOLD_MS) return;
    this.deps.log.log(`[EventLoopLag] windowMs=${ EventLoopLagMonitor.WINDOW_MS } p50Ms=${ p50 } p99Ms=${ p99 } maxMs=${ maxMs.toFixed(0) } sleepStalls=${ stats.sleepStalls } sleptMs=${ stats.sleptMs } maxAwakeStallMs=${ stats.maxAwakeStallMs }`);
  }

  private record(stall: ClassifiedMainStall): void {
    this.deps.log.log(`[MainStall] gapMs=${ stall.gapMs } cause=${ stall.cause } sleptMs=${ stall.sleptMs } startedAt=${ new Date(stall.startMs).toISOString() }`);
    if (stall.cause === 'main-thread') {
      this.stats.maxAwakeStallMs = Math.max(this.stats.maxAwakeStallMs, stall.gapMs);

      return;
    }
    this.stats.sleepStalls++;
    this.stats.sleptMs += stall.sleptMs;
    for (const listener of [...this.sleepListeners]) {
      try { listener(stall) } catch { /* one listener must not stop the others */ }
    }
  }

  private static emptyStats(): WindowStallStats {
    return { sleepStalls: 0, sleptMs: 0, maxAwakeStallMs: 0 };
  }
}

class NodeLagMonitorTimers implements LagMonitorTimers {
  setInterval(callback: () => void, delayMs: number): unknown {
    const timer = setInterval(callback, delayMs);

    timer.unref?.();

    return timer;
  }

  clearInterval(handle: unknown): void {
    clearInterval(handle as ReturnType<typeof setInterval>);
  }
}

/** The main process's one monitor; constructing it starts nothing. */
export const eventLoopLagMonitor = new EventLoopLagMonitor({
  createHistogram: () => monitorEventLoopDelay({ resolution: 20 }),
  classifier:      new SystemSleepStallClassifier(new DarwinSysctlSleepWindowSource()),
  log:             { log: line => Logging.perf.log(line) },
  now:             () => Date.now(),
  timers:          new NodeLagMonitorTimers(),
});
