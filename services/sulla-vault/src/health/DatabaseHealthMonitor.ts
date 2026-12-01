// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultHealthCheck } from './VaultHealthCheck.js';

/** The database round trip the monitor repeats (PostgresVaultHealthRepository#ping in production). */
export interface DatabaseProbe {
  ping(): Promise<void>;
}

export interface DatabaseHealthMonitorSettings {
  /** Pause between the end of one probe and the start of the next. */
  intervalMs:  number;
  /** A probe that has not answered by then counts as failed; the monitor moves on. */
  timeoutMs:   number;
  /** /healthz stays green while the last successful probe is at most this old. */
  stalenessMs: number;
}

/** Connection-class SQLSTATE (08006) so the /healthz route treats it as a database outage (503), not a crash (500). */
class DatabaseHealthProbeError extends Error {
  readonly code = '08006';
}

/**
 * Keeps the vault's database health in memory so /healthz never waits for a pool client.
 *
 * Under VM-wide CPU starvation the request-path SELECT 1 missed Docker's 3 s healthcheck
 * timeout and the vault was marked unhealthy while Postgres was fine. This monitor probes
 * in the background (one probe at a time, each bounded by its own timeout) and /healthz
 * answers from the last result: healthy while the last success is within the staleness
 * window, so a database that is really down still turns red within that window.
 */
export class DatabaseHealthMonitor implements VaultHealthCheck {
  static readonly defaultSettings: DatabaseHealthMonitorSettings = { intervalMs: 5_000, timeoutMs: 5_000, stalenessMs: 30_000 };

  private lastSuccessAt: number | undefined;
  private lastError: unknown;
  /** The bounded probe callers share; settles at the ping's answer or its timeout, whichever comes first. */
  private inFlight: Promise<void> | undefined;
  /** True from the start of a ping until it really settles, even after its timeout, so no second query stacks behind it. */
  private pingPending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(
    private readonly probe: DatabaseProbe,
    private readonly settings: DatabaseHealthMonitorSettings = DatabaseHealthMonitor.defaultSettings,
    private readonly now: () => number = Date.now,
  ) {}

  /** Runs the first probe now (resolves when it settles, never rejects) and keeps probing until stop(). */
  start(): Promise<void> {
    if (this.running) return this.inFlight ?? Promise.resolve();
    this.running = true;
    return this.probeAndSchedule();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /**
   * One bounded probe; joins the probe already in flight instead of stacking another on a starved pool.
   * While a timed-out ping has still not answered, it issues no new query: the timeout failure stands.
   */
  probeOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.pingPending) return Promise.resolve();
    this.inFlight = this.runProbe().finally(() => { this.inFlight = undefined });
    return this.inFlight;
  }

  /** Resolves when healthy; rejects with the last probe error (or a staleness error). Never touches the database. */
  async check(): Promise<void> {
    if (this.lastSuccessAt !== undefined && this.now() - this.lastSuccessAt <= this.settings.stalenessMs) return;
    throw this.lastError ?? new DatabaseHealthProbeError('Database health has not been confirmed yet');
  }

  private async probeAndSchedule(): Promise<void> {
    await this.probeOnce();
    if (!this.running) return;
    this.timer = setTimeout(() => { void this.probeAndSchedule() }, this.settings.intervalMs);
    this.timer.unref?.();
  }

  private async runProbe(): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new DatabaseHealthProbeError('Database health probe timed out')), this.settings.timeoutMs);
      timeout.unref?.();
    });
    const ping = this.trackPing();
    try {
      await Promise.race([ping, deadline]);
      this.lastSuccessAt = this.now();
      this.lastError = undefined;
    } catch (error) {
      this.lastError = error;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Starts the ping and marks it pending until it settles; a synchronous throw becomes a rejection. */
  private trackPing(): Promise<void> {
    this.pingPending = true;
    return new Promise<void>((resolve, reject) => {
      this.probe.ping().then(
        () => { this.pingPending = false; resolve() },
        (error: unknown) => { this.pingPending = false; reject(error) },
      );
    });
  }
}
