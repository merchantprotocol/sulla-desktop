// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Socket } from 'node:net';

import type pg from 'pg';

import type { VaultCallMetrics } from './CallTimeline.js';
import type { BrokerAdmissionController } from '../http/AdmissionController.js';
import { EventLoopLagMonitor } from './EventLoopLagMonitor.js';

interface PoolVitals {
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
}

/** Periodic, bounded-cost health sampler. Its timer is deliberately unref'd. */
export class VaultVitals {
  private readonly loopDelay: EventLoopLagMonitor;
  private timer?: ReturnType<typeof setInterval>;
  private previousCpu = process.cpuUsage();

  constructor(
    private readonly pool: PoolVitals | Pick<pg.Pool, 'totalCount' | 'idleCount' | 'waitingCount'>,
    private readonly calls: VaultCallMetrics,
    private readonly writeLog: (line: string) => void = line => console.info(line),
    private readonly intervalMs = 10_000,
    private readonly admission?: Pick<BrokerAdmissionController, 'snapshot'>,
    loopDelay?: EventLoopLagMonitor,
  ) {
    this.loopDelay = loopDelay ?? new EventLoopLagMonitor();
  }

  start(): this {
    if (this.timer) return this;
    this.loopDelay.start();
    this.previousCpu = process.cpuUsage();
    this.timer = setInterval(() => this.emit(), this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.loopDelay.stop();
  }

  private emit(): void {
    const cpu = process.cpuUsage(this.previousCpu);
    this.previousCpu = process.cpuUsage();
    const memory = process.memoryUsage();
    const processWithHandles = process as NodeJS.Process & { _getActiveHandles(): unknown[] };
    const handles = processWithHandles._getActiveHandles();
    const metrics = this.calls.snapshot();
    const admission = this.admission?.snapshot();
    const loopDelay = this.loopDelay.snapshotAndReset();
    const line = {
      eventLoopLagP50Ms: loopDelay.p50Ms,
      eventLoopLagP99Ms: loopDelay.p99Ms,
      eventLoopLagMaxMs: loopDelay.maxMs,
      inFlightCalls: metrics.inFlightCalls,
      inFlightStreams: metrics.inFlightStreams,
      memoryBudgetBytes: admission?.memoryBudgetBytes ?? null,
      reservedBytes: admission?.reservedBytes ?? 0,
      admissionInFlightCount: admission?.inFlightCount ?? 0,
      admissionRejectedCount: admission?.rejectedCount ?? 0,
      admissionEventLoopLagP99Ms: admission?.eventLoopLagP99Ms ?? loopDelay.p99Ms,
      admissionEventLoopLagThresholdMs: admission?.eventLoopLagThresholdMs ?? null,
      pgPoolTotal: this.pool.totalCount ?? null,
      pgPoolIdle: this.pool.idleCount ?? null,
      pgPoolWaiting: this.pool.waitingCount ?? null,
      cpuUserMs: this.round(cpu.user / 1000),
      cpuSystemMs: this.round(cpu.system / 1000),
      rssBytes: admission?.rssBytes ?? memory.rss,
      heapUsedBytes: memory.heapUsed,
      openSockets: handles.filter(handle => handle instanceof Socket && !handle.destroyed).length,
      activeHandles: handles.length,
    };
    this.writeLog(`[VaultVitals] ${ JSON.stringify(line) }`);
  }

  private round(value: number): number {
    return Math.round(value * 1000) / 1000;
  }
}
