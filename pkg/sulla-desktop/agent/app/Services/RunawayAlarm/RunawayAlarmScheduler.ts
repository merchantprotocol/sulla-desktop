// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayTickResult } from './RunawayAlarmTypes';

export interface RunawayAlarmTicker { tick(): Promise<RunawayTickResult> }
export interface RunawayQuitEvents { once(event: 'before-quit' | 'will-quit', listener: () => void): unknown }
export interface RunawaySchedulerLogger { error(message: string, error: unknown): void }

/** Runs the runaway alarm on a main-process timer, one tick at a time, from app start to quit. */
export class RunawayAlarmScheduler {
  static readonly INTERVAL_MS = 5 * 60_000;
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<RunawayTickResult | undefined>;

  constructor(private readonly alarm: RunawayAlarmTicker, private readonly logger: RunawaySchedulerLogger = console) {}

  /** Starts the timer; the first tick runs one interval after start so startup work and the database settle first. */
  start(app?: RunawayQuitEvents, intervalMs = RunawayAlarmScheduler.INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick() }, intervalMs);
    this.timer.unref?.();
    if (app) {
      const stop = () => this.stop();
      app.once('before-quit', stop);
      app.once('will-quit', stop);
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  tick(): Promise<RunawayTickResult | undefined> {
    if (this.inFlight) return this.inFlight;
    const run = this.alarm.tick().catch((error) => { this.logger.error('[RunawayAlarm] tick failed', error); return undefined })
      .finally(() => { if (this.inFlight === run) this.inFlight = undefined });
    this.inFlight = run;
    return run;
  }
}
