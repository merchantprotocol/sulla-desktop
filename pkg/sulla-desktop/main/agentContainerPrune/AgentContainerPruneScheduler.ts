// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AGENT_CONTAINER_PRUNE_INTERVAL_MS, AGENT_CONTAINER_PRUNE_STARTUP_DELAY_MS } from './AgentContainerPruneConfig';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type { AgentContainerPruneLastResult } from './AgentContainerPruneTypes';

export interface ScheduledAgentContainerPruner {
  runScheduledPass(): Promise<AgentContainerPruneLastResult>;
}

export interface PruneSchedulerTimers {
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

/** Starts a delayed boot pass and a five-minute cadence with a single-flight guard. */
export class AgentContainerPruneScheduler {
  private startupTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<void>;

  constructor(
    private readonly pruner: ScheduledAgentContainerPruner,
    private readonly logger: AgentContainerPruneLogger,
    private readonly intervalMs = AGENT_CONTAINER_PRUNE_INTERVAL_MS,
    private readonly startupDelayMs = AGENT_CONTAINER_PRUNE_STARTUP_DELAY_MS,
    private readonly timers: PruneSchedulerTimers = {
      setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout: timer => clearTimeout(timer),
      setInterval: (callback, milliseconds) => setInterval(callback, milliseconds),
      clearInterval: timer => clearInterval(timer),
    },
  ) {}

  start(): void {
    if (this.startupTimer || this.intervalTimer) return;
    this.logger.info(`Agent-container pruner scheduled: first pass in ${ this.startupDelayMs }ms, then every ${ this.intervalMs }ms.`);
    this.startupTimer = this.timers.setTimeout(() => {
      this.startupTimer = undefined;
      void this.runNow();
    }, this.startupDelayMs);
    this.intervalTimer = this.timers.setInterval(() => { void this.runNow() }, this.intervalMs);
  }

  async stop(): Promise<void> {
    if (this.startupTimer) this.timers.clearTimeout(this.startupTimer);
    if (this.intervalTimer) this.timers.clearInterval(this.intervalTimer);
    this.startupTimer = undefined;
    this.intervalTimer = undefined;
    await this.inFlight;
  }

  async runNow(): Promise<void> {
    if (this.inFlight) {
      this.logger.info('Agent-container prune tick joined the active single-flight pass.');
      await this.inFlight;
      return;
    }

    const current = Promise.resolve().then(() => this.pruner.runScheduledPass()).then(() => undefined).catch(error => {
      this.logger.error(`Agent-container prune scheduler pass failed: ${ String(error) }`);
    });
    this.inFlight = current;
    try {
      await current;
    } finally {
      if (this.inFlight === current) this.inFlight = undefined;
    }
  }
}
