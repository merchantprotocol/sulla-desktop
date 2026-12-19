// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentDependencyIdleReclaimSummary } from './AgentDependencyIdleReclaimPass';
import type { DependencyReclaimLogger } from './AgentDependencyReclaimTypes';

export interface ScheduledDependencyIdleReclaimPass {
  run(): Promise<AgentDependencyIdleReclaimSummary>;
}

export interface DependencyReclaimTimers {
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

/** Delayed boot pass then a fixed cadence; ticks that land during a pass join it (single flight). */
export class AgentDependencyIdleReclaimScheduler {
  static readonly INTERVAL_MS = 5 * 60_000;
  static readonly STARTUP_DELAY_MS = 3 * 60_000;

  private startupTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;

  constructor(
    private readonly pass: ScheduledDependencyIdleReclaimPass,
    private readonly logger: DependencyReclaimLogger,
    private readonly intervalMs = AgentDependencyIdleReclaimScheduler.INTERVAL_MS,
    private readonly startupDelayMs = AgentDependencyIdleReclaimScheduler.STARTUP_DELAY_MS,
    private readonly timers: DependencyReclaimTimers = {
      setTimeout:    (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout:  timer => clearTimeout(timer),
      setInterval:   (callback, milliseconds) => setInterval(callback, milliseconds),
      clearInterval: timer => clearInterval(timer),
    },
  ) {}

  start(): void {
    if (this.startupTimer || this.intervalTimer) return;
    this.startupTimer = this.timers.setTimeout(() => {
      this.startupTimer = undefined;
      void this.runNow();
    }, this.startupDelayMs);
    this.intervalTimer = this.timers.setInterval(() => { void this.runNow() }, this.intervalMs);
    (this.startupTimer as { unref?: () => void }).unref?.();
    (this.intervalTimer as { unref?: () => void }).unref?.();
  }

  async stop(): Promise<void> {
    if (this.startupTimer) this.timers.clearTimeout(this.startupTimer);
    if (this.intervalTimer) this.timers.clearInterval(this.intervalTimer);
    this.startupTimer = undefined;
    this.intervalTimer = undefined;
    await this.inFlight;
  }

  async runNow(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const current = Promise.resolve().then(() => this.pass.run()).then((summary) => {
      if (summary.status !== 'disabled' && (summary.reclaimed || summary.status === 'failed')) {
        this.logger.info(`[AgentDependencyReclaim] idle pass ${ summary.status }: checked=${ summary.checked } reclaimed=${ summary.reclaimed } freed=${ summary.bytesFreed } bytes`);
      }
    }).catch((error) => {
      this.logger.warn(`[AgentDependencyReclaim] idle pass failed: ${ (error as Error)?.message ?? String(error) }`);
    });
    this.inFlight = current;
    try {
      await current;
    } finally {
      if (this.inFlight === current) this.inFlight = undefined;
    }
  }
}
