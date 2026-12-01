// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Response } from 'express';
import { performance } from 'node:perf_hooks';

import { LocalVaultError } from '../localAuthority/LocalVaultError.js';

class BufferedGitHubLease {
  private readonly controller = new AbortController();
  private readonly deadline: number;
  private readonly timer: NodeJS.Timeout;
  private workDone = false;
  private transportDone = false;
  private released = false;

  constructor(
    private readonly response: Response,
    timeoutMs: number,
    private readonly release: () => void,
    private readonly now: () => number,
  ) {
    this.deadline = this.now() + timeoutMs;
    this.timer = setTimeout(() => this.expire(), timeoutMs);
    this.timer.unref();
    response.once('finish', this.finishTransport);
    response.once('close', this.closeTransport);
    if (response.destroyed) this.closeTransport();
  }

  get signal(): AbortSignal { return this.controller.signal; }

  requireActive(): void {
    if (this.now() >= this.deadline) this.expire();
    this.signal.throwIfAborted();
  }

  /** Reply to timeout promptly, but keep the slot until the underlying work settles. */
  async run(work: () => Promise<void>): Promise<void> {
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(this.signal.reason);
      this.signal.addEventListener('abort', abort, { once: true });
      if (this.signal.aborted) abort();
    });
    const settled = Promise.resolve().then(() => {
      this.requireActive();
      return work();
    }).catch(error => {
      // CPU work can throw after the monotonic cutoff before the timer can fire.
      // AbortController retains the first typed reason if a disconnect already won.
      this.requireActive();
      throw error;
    }).finally(() => this.finishWork());
    try {
      await Promise.race([settled, aborted]);
    } finally {
      this.signal.removeEventListener('abort', abort);
    }
  }

  private finishWork(): void {
    this.workDone = true;
    this.maybeRelease();
  }

  private readonly closeTransport = (): void => {
    if (!this.response.writableFinished) {
      this.controller.abort(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected', 'client_disconnected'));
    }
    this.finishTransport();
  };

  private readonly finishTransport = (): void => {
    this.transportDone = true;
    clearTimeout(this.timer);
    this.response.removeListener('finish', this.finishTransport);
    this.response.removeListener('close', this.closeTransport);
    this.maybeRelease();
  };

  private expire(): void {
    this.controller.abort(new LocalVaultError('upstream_timeout', 504, 'Broker GitHub JSON deadline exceeded', 'github_json_deadline'));
    if (this.response.headersSent && !this.response.writableFinished) this.response.destroy();
  }

  private maybeRelease(): void {
    if (!this.workDone || !this.transportDone || this.released) return;
    this.released = true;
    this.release();
  }
}

/** At most two credential-bearing GitHub envelopes are processed or flushed at a time.
 * The lease covers the upstream buffer, JSON inspection and downstream serialization, not just socket reads. */
export class BufferedGitHubAdmission {
  private active = 0;

  constructor(
    private readonly limit = 2,
    private readonly timeoutMs = 30_000,
    private readonly now: () => number = () => performance.now(),
  ) {}

  handles(input: { operation?: unknown; responseType?: unknown } | undefined): boolean {
    return (input?.operation === 'github.api' || input?.operation === 'github.graphql') &&
      (input.responseType === undefined || input.responseType === 'json');
  }

  enter(response: Response): BufferedGitHubLease {
    if (this.active >= this.limit) {
      throw new LocalVaultError('upstream_failed', 503, 'Broker GitHub JSON capacity is busy', 'github_json_capacity');
    }
    this.active++;
    return new BufferedGitHubLease(response, this.timeoutMs, () => { this.active--; }, this.now);
  }
}
