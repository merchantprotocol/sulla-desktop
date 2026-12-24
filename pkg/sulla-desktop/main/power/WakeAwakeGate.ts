// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

interface WakeAwakeWaiter {
  resolve(): void;
  reject(error: unknown): void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Holds background launches until the power state is awake. Waiters are released by
 * the awake event itself: nothing here polls or sets a timer.
 */
export class WakeAwakeGate {
  private readonly waiters = new Set<WakeAwakeWaiter>();

  get size(): number {
    return this.waiters.size;
  }

  /** Wait for the next release(); an abort rejects only this waiter with the error the factory builds. */
  wait(signal: AbortSignal | undefined, abortError: (signalReason: unknown) => unknown): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    return new Promise<void>((resolve, reject) => {
      const waiter: WakeAwakeWaiter = { resolve, reject, signal };
      if (signal) {
        waiter.onAbort = () => {
          if (!this.waiters.delete(waiter)) return;
          reject(abortError(signal.reason));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.add(waiter);
    });
  }

  /** The power state became awake: let every waiter continue. */
  release(): void {
    for (const waiter of this.take()) waiter.resolve();
  }

  /** Shutdown: reject every waiter. */
  cancelAll(error: () => unknown): void {
    for (const waiter of this.take()) waiter.reject(error());
  }

  private take(): WakeAwakeWaiter[] {
    const waiters = [...this.waiters];
    this.waiters.clear();
    for (const waiter of waiters) {
      if (waiter.onAbort) waiter.signal?.removeEventListener('abort', waiter.onAbort);
    }
    return waiters;
  }
}
