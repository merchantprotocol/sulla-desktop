// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Runs catch-up work through one shared concurrency limit across listener events. */
export class BoundedCatchUpQueue {
  private readonly pending: Array<() => Promise<void>> = [];
  private active = 0;

  constructor(private readonly concurrency = 4) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
      throw new Error('Catch-up queue concurrency must be a positive integer');
    }
  }

  /** Resolves after every task settles, preserving each result for the caller. */
  run<T>(tasks: ReadonlyArray<() => Promise<T>>): Promise<Array<PromiseSettledResult<T>>> {
    const results = tasks.map(task => new Promise<PromiseSettledResult<T>>(resolve => {
      this.pending.push(async() => {
        try {
          resolve({ status: 'fulfilled', value: await task() });
        } catch (reason) {
          resolve({ status: 'rejected', reason });
        }
      });
    }));
    this.drain();
    return Promise.all(results);
  }

  private drain(): void {
    while (this.active < this.concurrency && this.pending.length > 0) {
      const task = this.pending.shift()!;
      this.active += 1;
      void task().finally(() => {
        this.active -= 1;
        this.drain();
      });
    }
  }
}
