// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  AGENT_CONTAINER_PRUNE_INTERVAL_MS,
  AGENT_CONTAINER_PRUNE_LOW_DISK_CATCH_UP_MS,
  AGENT_CONTAINER_PRUNE_LOW_DISK_MAX_CONSECUTIVE_DEFERRALS,
  AGENT_CONTAINER_PRUNE_LOW_DISK_POLL_MS,
  AGENT_CONTAINER_PRUNE_STARTUP_DELAY_MS,
} from './AgentContainerPruneConfig';
import type { PruneLowDiskCheckPort, PruneLowDiskReading } from './AgentContainerPruneLowDiskCheck';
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

/** How the scheduler treats wake-admission deferrals while the VM is low on disk. */
export interface PruneLowDiskOverride {
  check: PruneLowDiskCheckPort;
  catchUpDelayMs?: number;
  maxConsecutiveDeferrals?: number;
}

/**
 * Delayed boot and five-minute passes are single-flight; manual/on-demand passes bypass this scheduler.
 * When the VM is low on disk, wake admission may no longer starve the pass: backlog and launch-active
 * never defer it (removals only touch stopped containers behind the per-hash gate), wake-protection
 * defers at most a few times with a short catch-up retry, and only power still defers unconditionally.
 */
export class AgentContainerPruneScheduler {
  private startupTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private lowDiskPollTimer?: ReturnType<typeof setInterval>;
  private catchUpTimer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  private started = false;
  private lowDiskDeferrals = 0;
  private pressureTriggered = false;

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
    private readonly lowDisk?: PruneLowDiskOverride,
  ) {}

  start(): void {
    if (this.startupTimer || this.intervalTimer) return;
    this.started = true;
    this.pressureTriggered = false;
    this.logger.info(`Agent-container pruner scheduled: first pass in ${ this.startupDelayMs }ms, then every ${ this.intervalMs }ms.`);
    this.startupTimer = this.timers.setTimeout(() => {
      this.startupTimer = undefined;
      void this.runNow();
    }, this.startupDelayMs);
    this.intervalTimer = this.timers.setInterval(() => { void this.runNow() }, this.intervalMs);
    if (this.lowDisk) {
      this.lowDiskPollTimer = this.timers.setInterval(() => { void this.checkForLowDisk() }, AGENT_CONTAINER_PRUNE_LOW_DISK_POLL_MS);
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.startupTimer) this.timers.clearTimeout(this.startupTimer);
    if (this.intervalTimer) this.timers.clearInterval(this.intervalTimer);
    if (this.lowDiskPollTimer) this.timers.clearInterval(this.lowDiskPollTimer);
    this.clearCatchUp();
    this.startupTimer = undefined;
    this.intervalTimer = undefined;
    this.lowDiskPollTimer = undefined;
    this.pressureTriggered = false;
    await this.inFlight;
  }

  async runNow(): Promise<void> {
    if (this.inFlight) {
      this.logger.info('Agent-container prune tick joined the active single-flight pass.');
      await this.inFlight;
      return;
    }

    const current = Promise.resolve().then(async() => {
      if (await this.deferForMaintenanceIfNeeded()) return undefined;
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

  /** Poll the configured VM threshold and immediately schedule one pressure pass per low-space episode. */
  async checkForLowDisk(): Promise<void> {
    if (!this.started) return;
    const disk = await this.readLowDisk();
    if (!this.started) return;
    if (!disk) return;
    if (!disk.low) {
      this.pressureTriggered = false;
      return;
    }
    if (this.pressureTriggered) return;
    this.pressureTriggered = true;
    const diskState = this.describeLowDisk(disk);
    this.logger.warn(`Low VM data-disk space detected (${ diskState }); triggering agent-container cleanup immediately.`);
    if (this.startupTimer) {
      this.timers.clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
    // If a healthy-disk pass started just before the threshold crossing, wait for it and
    // then run again so the pressure-specific one-hour grace is actually applied.
    const active = this.inFlight;
    if (active) await active;
    // stop() may have run while that pass finished; a stopped scheduler starts no new pass.
    if (!this.started) return;
    await this.runNow();
  }

  private async deferForMaintenanceIfNeeded(): Promise<boolean> {
    let maintenance: PruneMaintenanceDeferral;
    try {
      maintenance = this.maintenanceDeferral();
    } catch (error) {
      this.logger.warn(`Agent-container prune deferred because wake-admission maintenance status could not be read: ${ String(error) }; retrying on the next existing scheduled tick.`);
      return true;
    }
    if (!maintenance.defer) {
      this.lowDiskDeferrals = 0;
      this.clearCatchUp();
      return false;
    }

    const reasons = maintenance.reasons.length > 0 ? ` (${ maintenance.reasons.join(', ') })` : '';
    if (maintenance.reasons.includes('power')) {
      this.logger.info(`Agent-container prune deferred by wake admission${ reasons }; retrying on the next existing scheduled tick.`);
      return true;
    }

    const disk = await this.readLowDisk();
    if (!disk?.low) {
      this.lowDiskDeferrals = 0;
      this.logger.info(`Agent-container prune deferred by wake admission${ reasons }; retrying on the next existing scheduled tick.`);
      return true;
    }

    const maxDeferrals = this.lowDisk?.maxConsecutiveDeferrals ?? AGENT_CONTAINER_PRUNE_LOW_DISK_MAX_CONSECUTIVE_DEFERRALS;
    const diskState = this.describeLowDisk(disk);
    if (maintenance.reasons.includes('wake-protection') && this.lowDiskDeferrals < maxDeferrals) {
      this.lowDiskDeferrals++;
      const delayMs = this.lowDisk?.catchUpDelayMs ?? AGENT_CONTAINER_PRUNE_LOW_DISK_CATCH_UP_MS;
      this.logger.info(`Agent-container prune deferred by wake admission${ reasons } under low disk (${ diskState }); deferral ${ this.lowDiskDeferrals }/${ maxDeferrals }, catch-up in ${ delayMs }ms.`);
      this.scheduleCatchUp(delayMs);
      return true;
    }

    const why = maintenance.reasons.includes('wake-protection')
      ? `after ${ this.lowDiskDeferrals } consecutive low-disk deferrals`
      : 'backlog/launch-active never defer cleanup of stopped containers';
    this.logger.warn(`Low-disk override: running agent-container prune despite wake admission${ reasons } (${ diskState }); ${ why }.`);
    this.lowDiskDeferrals = 0;
    this.clearCatchUp();
    return false;
  }

  /** Undefined (keep the existing deferral) when no check is wired or the disk can't be read. */
  private async readLowDisk(): Promise<PruneLowDiskReading | undefined> {
    if (!this.lowDisk) return undefined;
    try {
      return await this.lowDisk.check.read();
    } catch (error) {
      this.logger.warn(`Agent-container prune could not read VM free space for the low-disk override: ${ String(error) }; keeping the wake-admission deferral.`);
      return undefined;
    }
  }

  private describeLowDisk(disk: PruneLowDiskReading): string {
    const free = disk.freeBytes === undefined ? 'VM free unknown' : `VM free ${ disk.freeBytes } bytes`;
    const used = disk.usedPercent === undefined ? '' : `, ${ disk.usedPercent }% used`;
    const usedTrigger = disk.triggerUsedPercent === undefined ? '' : ` / ${ disk.triggerUsedPercent }% used`;
    return `${ free }${ used }; trigger ${ disk.triggerFreeBytes } bytes free${ usedTrigger }`;
  }

  private scheduleCatchUp(delayMs: number): void {
    if (!this.started) return;
    this.clearCatchUp();
    this.catchUpTimer = this.timers.setTimeout(() => {
      this.catchUpTimer = undefined;
      void this.runNow();
    }, delayMs);
  }

  private clearCatchUp(): void {
    if (this.catchUpTimer) this.timers.clearTimeout(this.catchUpTimer);
    this.catchUpTimer = undefined;
  }
}
