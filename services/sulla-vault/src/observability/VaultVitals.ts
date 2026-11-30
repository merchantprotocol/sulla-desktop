// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Socket } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import type pg from 'pg';

import type { VaultCallMetrics } from './CallTimeline.js';

interface PoolVitals {
  totalCount?: number;
  idleCount?: number;
  waitingCount?: number;
}

/** Periodic, bounded-cost health sampler. Its timer is deliberately unref'd. */
export class VaultVitals {
  private readonly loopDelay = monitorEventLoopDelay({ resolution: 20 });
  private timer?: ReturnType<typeof setInterval>;
  private previousCpu = process.cpuUsage();

  constructor(
    private readonly pool: PoolVitals | Pick<pg.Pool, 'totalCount' | 'idleCount' | 'waitingCount'>,
    private readonly calls: VaultCallMetrics,
    private readonly writeLog: (line: string) => void = line => console.info(line),
    private readonly intervalMs = 10_000,
  ) {}

  start(): this {
    if (this.timer) return this;
    this.loopDelay.enable();
    this.previousCpu = process.cpuUsage();
    this.timer = setInterval(() => this.emit(), this.intervalMs);
    this.timer.unref?.();
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.loopDelay.disable();
  }

  private emit(): void {
    const cpu = process.cpuUsage(this.previousCpu);
    this.previousCpu = process.cpuUsage();
    const memory = process.memoryUsage();
    const processWithHandles = process as NodeJS.Process & { _getActiveHandles(): unknown[] };
    const handles = processWithHandles._getActiveHandles();
    const metrics = this.calls.snapshot();
    const line = {
      eventLoopLagP50Ms: this.toMilliseconds(this.loopDelay.percentile(50)),
      eventLoopLagP99Ms: this.toMilliseconds(this.loopDelay.percentile(99)),
      eventLoopLagMaxMs: this.toMilliseconds(this.loopDelay.max),
      inFlightCalls: metrics.inFlightCalls,
      inFlightStreams: metrics.inFlightStreams,
      pgPoolTotal: this.pool.totalCount ?? null,
      pgPoolIdle: this.pool.idleCount ?? null,
      pgPoolWaiting: this.pool.waitingCount ?? null,
      cpuUserMs: this.round(cpu.user / 1000),
      cpuSystemMs: this.round(cpu.system / 1000),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      openSockets: handles.filter(handle => handle instanceof Socket && !handle.destroyed).length,
      activeHandles: handles.length,
    };
    try { this.writeLog(`[VaultVitals] ${ JSON.stringify(line) }`); }
    finally { this.loopDelay.reset(); }
  }

  private toMilliseconds(nanoseconds: number): number {
    return this.round(nanoseconds / 1_000_000);
  }

  private round(value: number): number {
    return Math.round(value * 1000) / 1000;
  }
}
