// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ProviderCliCacheOwnershipUnavailableError, type ProviderCliCacheConsumerInventory, type ProviderCliCacheOwnership } from './ProviderCliCacheOwnership';

/** One registered owner; releasing it twice is a no-op. */
export interface ProviderCliLiveSnapshotHold {
  release(): void;
}

/**
 * In-process inventory of the provider CLI snapshots that live (or recovering)
 * agent containers use. Sulla Desktop runs as a single instance and every
 * container launch goes through this process, so the registry is complete for
 * containers that are starting, running, or being rebuilt after they vanished.
 * Containers that already exist (running, stopped, parked) are additionally
 * protected by the janitor's mount re-check immediately before each delete.
 */
export class ProviderCliLiveSnapshotRegistry {
  private readonly holds = new Map<number, unknown>();
  private nextId = 0;

  hold(snapshot: unknown): ProviderCliLiveSnapshotHold {
    if (snapshot === undefined || snapshot === null) return { release: () => undefined };
    const id = ++this.nextId;
    this.holds.set(id, snapshot);
    return { release: () => { this.holds.delete(id) } };
  }

  /** Authoritative: this process is the only one that launches agent containers. */
  inventory(): ProviderCliCacheConsumerInventory {
    return { authoritative: true, snapshots: [...this.holds.values()] };
  }

  get size(): number {
    return this.holds.size;
  }
}

/** Released once the launch has created its container (or failed). Never awaits the database. */
export interface ProviderCliLaunchAdmission {
  readonly leased: boolean;
  release(): void;
}

export interface ProviderCliLaunchFenceLogger {
  warn(message: string): void;
}

/** A delay that ends early when its signal aborts; never rejects. */
export class ProviderCliAbortableDelay {
  wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, milliseconds);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
}

/** Timing for ProviderCliLaunchFence; every value is bounded by `deadlineMs`. */
export interface ProviderCliLaunchFenceTiming {
  deadlineMs: number;
  delays: readonly number[];
  delay: Pick<ProviderCliAbortableDelay, 'wait'>;
}

type ProviderCliLeaseAttempt =
  | { kind: 'leased'; lease: Awaited<ReturnType<ProviderCliCacheOwnership['acquireUseLease']>> }
  | { kind: 'failed'; error: unknown }
  | { kind: 'stopped' };

/**
 * Shared-lease admission for a launch or install that resolves a versioned
 * CLI path. A launch is never delayed past `deadlineMs` (or its own abort):
 * only a held exclusive lease (a prune deciding what to delete) is retried,
 * any other failure — database outage, slow pool checkout, missing lease
 * table — continues unfenced at once with main's pre-lease protection (task
 * pins, the live inventory, the prune's per-delete live check and the
 * janitor's mount re-check). Release never blocks the caller.
 */
export class ProviderCliLaunchFence {
  static readonly DEFAULT_TIMING: ProviderCliLaunchFenceTiming = {
    deadlineMs: 3_000,
    delays:     [100, 250, 500, 1_000],
    delay:      new ProviderCliAbortableDelay(),
  };

  /** Safety cap on attempts within one deadline (a zero or synchronous delay cannot spin). */
  static readonly MAX_ATTEMPTS = 50;

  private readonly timing: ProviderCliLaunchFenceTiming;

  constructor(
    private readonly ownership: () => Promise<Pick<ProviderCliCacheOwnership, 'acquireUseLease'>>,
    private readonly logger: ProviderCliLaunchFenceLogger,
    timing: Partial<ProviderCliLaunchFenceTiming> = {},
  ) {
    this.timing = { ...ProviderCliLaunchFence.DEFAULT_TIMING, ...timing };
  }

  async admit(pinnedVersionCount: number, signal?: AbortSignal): Promise<ProviderCliLaunchAdmission> {
    if (!(pinnedVersionCount > 0)) return this.unleased();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.timing.deadlineMs);
    const stop = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
    let detail = 'aborted';
    try {
      // Retries continue (at the last delay) only until the deadline or the launch aborts.
      for (let attempt = 0; !stop.aborted && attempt < ProviderCliLaunchFence.MAX_ATTEMPTS; attempt++) {
        const outcome = await this.attempt(stop);
        if (outcome.kind === 'leased') {
          const lease = outcome.lease;
          return { leased: true, release: () => this.releaseQuietly(lease) };
        }
        if (outcome.kind === 'stopped') {
          detail = deadline.signal.aborted ? `no lease within ${ this.timing.deadlineMs } ms` : 'launch aborted';
          break;
        }
        detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        // Only a held exclusive lease clears by itself soon; anything else fails fast.
        if (!this.isExclusiveHeld(outcome.error)) break;
        const delays = this.timing.delays;
        await this.timing.delay.wait(delays.length ? delays[Math.min(attempt, delays.length - 1)] : 0, stop);
        if (stop.aborted) detail = deadline.signal.aborted ? `no lease within ${ this.timing.deadlineMs } ms` : 'launch aborted';
      }
    } finally {
      clearTimeout(timer);
    }
    this.logger.warn(`[provider-cli] CLI cache lease unavailable; launching without it: ${ detail }`);
    return this.unleased();
  }

  /** Runs `operation` while holding a shared lease when one can be taken. */
  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const admission = await this.admit(1, signal);
    try {
      return await operation();
    } finally {
      admission.release();
    }
  }

  /** One acquisition raced against `stop`; a lease that arrives late is released in the background. */
  private async attempt(stop: AbortSignal): Promise<ProviderCliLeaseAttempt> {
    const acquisition = Promise.resolve().then(async() => await (await this.ownership()).acquireUseLease());
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<ProviderCliLeaseAttempt>((resolve) => {
      onAbort = () => resolve({ kind: 'stopped' });
      if (stop.aborted) onAbort();
      else stop.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const outcome = await Promise.race([
        acquisition.then(lease => ({ kind: 'leased' as const, lease }), (error: unknown) => ({ kind: 'failed' as const, error })),
        stopped,
      ]);
      if (outcome.kind === 'stopped') {
        acquisition.then(lease => this.releaseQuietly(lease), () => undefined);
      }
      return outcome;
    } finally {
      if (onAbort) stop.removeEventListener('abort', onAbort);
    }
  }

  private isExclusiveHeld(error: unknown): boolean {
    return error instanceof ProviderCliCacheOwnershipUnavailableError && error.reason === 'cross-process-lease-unavailable';
  }

  private releaseQuietly(lease: { cancel(): Promise<void> }): void {
    void Promise.resolve().then(() => lease.cancel()).catch((error: unknown) => {
      this.logger.warn(`[provider-cli] CLI cache lease release failed: ${ error instanceof Error ? error.message : String(error) }`);
    });
  }

  private unleased(): ProviderCliLaunchAdmission {
    return { leased: false, release: () => undefined };
  }
}
