// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';

export interface ScheduledDispatchReadinessProbe {
  isReady(): Promise<boolean>;
}

export interface ScheduledDispatchReadinessOptions {
  /** Maximum time a scheduled fire may wait before it is left unclaimed. */
  maxWaitMs?: number;
  /** Delay between readiness probes. */
  pollIntervalMs?: number;
  /** Injectable monotonic clock and delay for deterministic tests. */
  now?: () => number;
  delay?: (milliseconds: number) => Promise<void>;
}

const DEFAULT_MAX_WAIT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 500;

export class ScheduledDispatchReadinessError extends Error {
  constructor(maxWaitMs: number) {
    super(`Sulla Files did not become ready within ${ maxWaitMs }ms; scheduled fire remains unclaimed`);
    this.name = 'ScheduledDispatchReadinessError';
  }
}

/** Waits for a scheduled-only prerequisite before any fire claim or side effect. */
export class ScheduledDispatchReadiness {
  private readonly maxWaitMs: number;
  private readonly pollIntervalMs: number;
  private readonly now: () => number;
  private readonly delay: (milliseconds: number) => Promise<void>;
  private pending?: Promise<void>;

  constructor(
    private readonly probe: ScheduledDispatchReadinessProbe,
    options: ScheduledDispatchReadinessOptions = {},
  ) {
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.now = options.now ?? (() => performance.now());
    this.delay = options.delay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  }

  async waitUntilReady(): Promise<void> {
    if (this.pending) return this.pending;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new ScheduledDispatchReadinessError(this.maxWaitMs));
      }, this.maxWaitMs);
    });
    const poll = this.pollUntilReady(() => expired);
    poll.catch(() => undefined);
    const pending = Promise.race([poll, timeout]);
    this.pending = pending;
    try {
      await pending;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.pending === pending) this.pending = undefined;
    }
  }

  private async pollUntilReady(expired: () => boolean): Promise<void> {
    const deadline = this.now() + this.maxWaitMs;
    let firstProbe = true;

    while (!expired() && (firstProbe || this.now() < deadline)) {
      firstProbe = false;
      let ready = false;
      try {
        ready = await this.probe.isReady();
      } catch {
        // A transient probe failure is still a readiness miss; keep retrying
        // until the same bounded deadline as an explicit not-ready result.
      }
      if (expired()) return;
      if (ready) return;

      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) break;

      await this.delay(Math.min(this.pollIntervalMs, remainingMs));
      if (expired()) return;
    }

    if (expired()) return;
    throw new ScheduledDispatchReadinessError(this.maxWaitMs);
  }
}
