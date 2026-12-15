// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AGENT_CONTAINER_PRUNE_INTERVAL_MS, AGENT_CONTAINER_PRUNE_STARTUP_DELAY_MS } from './AgentContainerPruneConfig';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type { AgentContainerPruneLastResult } from './AgentContainerPruneTypes';

export interface ScheduledAgentContainerPruner {
  runScheduledPass(): Promise<AgentContainerPruneLastResult>;
}

export interface PruneMaintenanceDeferral {
  defer: boolean;
  reasons: readonly string[];
}

export interface PruneSchedulerTimers {
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, milliseconds: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

/** Delayed boot and five-minute passes are single-flight; manual/on-demand passes bypass this scheduler. */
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
    private readonly maintenanceDeferral: () => PruneMaintenanceDeferral = () => ({ defer: false, reasons: [] }),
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

    const current = Promise.resolve().then(() => {
      if (this.deferForMaintenanceIfNeeded()) return undefined;
      return this.pruner.runScheduledPass();
    }).then(() => undefined).catch(error => {
      this.logger.error(`Agent-container prune scheduler pass failed: ${ String(error) }`);
    });
    this.inFlight = current;
    try {
      await current;
    } finally {
      if (this.inFlight === current) this.inFlight = undefined;
    }
  }

  private deferForMaintenanceIfNeeded(): boolean {
    let maintenance: PruneMaintenanceDeferral;
    try {
      maintenance = this.maintenanceDeferral();
    } catch (error) {
      this.logger.warn(`Agent-container prune deferred because wake-admission maintenance status could not be read: ${ String(error) }; retrying on the next existing scheduled tick.`);
      return true;
    }
    if (!maintenance.defer) return false;

    const reasons = maintenance.reasons.length > 0 ? ` (${ maintenance.reasons.join(', ') })` : '';
    this.logger.info(`Agent-container prune deferred by wake admission${ reasons }; retrying on the next existing scheduled tick.`);
    return true;
  }
}
