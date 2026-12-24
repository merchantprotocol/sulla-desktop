// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { RuntimeLeaseRepository } from '../database/repositories/RuntimeLeaseRepository';

/** Maintains one process lease, renewed every ten seconds and expired after thirty. */
export class RuntimeLeaseService {
  static readonly HEARTBEAT_INTERVAL_MS = 10_000;

  readonly runtimeId: string;
  private timer?: ReturnType<typeof setInterval>;
  private heartbeatInFlight?: Promise<void>;
  private stopped = false;

  constructor(
    private readonly repository: Pick<RuntimeLeaseRepository, 'heartbeat' | 'release'>,
    runtimeId: string = randomUUID(),
    private readonly reportError: (error: unknown) => void = error => console.warn('[RuntimeLease] heartbeat failed:', error),
  ) {
    this.runtimeId = runtimeId;
  }

  start(): void {
    if (this.timer || this.stopped) return;
    void this.beat();
    this.timer = setInterval(() => { void this.beat() }, RuntimeLeaseService.HEARTBEAT_INTERVAL_MS);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.heartbeatInFlight;
    try {
      await this.repository.release(this.runtimeId);
    } catch (error) {
      this.reportError(error);
    }
  }

  private beat(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const heartbeat = this.repository.heartbeat(this.runtimeId).catch(error => {
      this.reportError(error);
    });
    this.heartbeatInFlight = heartbeat;
    void heartbeat.finally(() => {
      if (this.heartbeatInFlight === heartbeat) this.heartbeatInFlight = undefined;
    });
    return heartbeat;
  }
}
