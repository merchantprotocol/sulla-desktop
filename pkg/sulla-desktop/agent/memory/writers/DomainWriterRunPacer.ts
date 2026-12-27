// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WriterTimerPort } from './DomainWriterContracts';

export interface DomainWriterRunPacerOptions {
  /** Maximum number of domain writer turns allowed in flight at once across all domains. */
  readonly maxConcurrentRuns?:  number;
  /** Minimum spacing in milliseconds between consecutive writer turn starts across all domains. */
  readonly minStartIntervalMs?: number;
  readonly now?:                () => number;
  readonly timers?:             WriterTimerPort;
}

interface QueuedWaiter {
  readonly resolve:             (release: () => void) => void;
  readonly reject:              (error: Error) => void;
  readonly resolveAbortMessage: () => string;
  readonly signal?:             AbortSignal;
  readonly onAbort?:            () => void;
}

/**
 * Shared concurrency and start-rate pacer for the eight singleton domain
 * memory writers. Keeps background memory extraction from bursting all eight
 * domains simultaneously against a single provider's RPM ceiling while
 * honoring AbortSignals immediately when a writer stops or is disabled.
 */
export class DomainWriterRunPacer {
  static readonly DEFAULT_MAX_CONCURRENT_RUNS = 2;
  static readonly DEFAULT_MIN_START_INTERVAL_MS = 4_000;

  private readonly maxConcurrentRuns: number;
  private readonly minStartIntervalMs: number;
  private readonly now: () => number;
  private readonly timers: WriterTimerPort;

  private active = 0;
  private lastStartAt: number | null = null;
  private spacingTimer: unknown = null;
  private readonly queue: QueuedWaiter[] = [];

  constructor(options: DomainWriterRunPacerOptions = {}) {
    this.maxConcurrentRuns = Math.max(1, Math.floor(options.maxConcurrentRuns ?? DomainWriterRunPacer.DEFAULT_MAX_CONCURRENT_RUNS));
    this.minStartIntervalMs = Math.max(0, Math.floor(options.minStartIntervalMs ?? DomainWriterRunPacer.DEFAULT_MIN_START_INTERVAL_MS));
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? DomainWriterRunPacer.defaultTimers();
  }

  get activeCount(): number {
    return this.active;
  }

  get queuedCount(): number {
    return this.queue.length;
  }

  /** Run `action` under the shared concurrency and start-spacing bounds. */
  async run<T>(
    signal: AbortSignal | undefined,
    action: () => Promise<T>,
    abortMessage: string | (() => string) = 'memory writer run was stopped',
  ): Promise<T> {
    const resolveAbortMessage = () => (typeof abortMessage === 'function' ? abortMessage() : abortMessage);
    const release = await this.acquire(signal, resolveAbortMessage);
    try {
      return await action();
    } finally {
      release();
    }
  }

  private acquire(signal: AbortSignal | undefined, resolveAbortMessage: () => string): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(new Error(resolveAbortMessage()));
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        resolve,
        reject,
        resolveAbortMessage,
        signal,
        onAbort: signal
          ? () => {
            const index = this.queue.indexOf(waiter);
            if (index >= 0) this.queue.splice(index, 1);
            if (this.queue.length === 0 && this.spacingTimer !== null) {
              this.timers.clear(this.spacingTimer);
              this.spacingTimer = null;
            }
            reject(new Error(resolveAbortMessage()));
          }
          : undefined,
      };
      if (signal && waiter.onAbort) {
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queue.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    while (this.active < this.maxConcurrentRuns && this.queue.length > 0) {
      const waitMs = this.remainingSpacingMs();
      if (waitMs > 0) {
        this.spacingTimer ??= this.timers.set(() => {
          this.spacingTimer = null;
          this.pump();
        }, waitMs);
        return;
      }

      const next = this.queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(new Error(next.resolveAbortMessage()));
        continue;
      }

      this.active++;
      this.lastStartAt = this.now();
      let released = false;
      next.resolve(() => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
        this.pump();
      });
    }
  }

  private remainingSpacingMs(): number {
    if (this.minStartIntervalMs <= 0 || this.lastStartAt === null) return 0;
    return Math.max(0, this.lastStartAt + this.minStartIntervalMs - this.now());
  }

  private static defaultTimers(): WriterTimerPort {
    return {
      set(callback: () => void, delayMs: number): unknown {
        const handle = setTimeout(callback, delayMs);
        (handle as { unref?: () => void }).unref?.();
        return handle;
      },
      clear(handle: unknown): void {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    };
  }
}
