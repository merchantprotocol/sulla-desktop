// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type RecallRequestOutcome<T> =
  | { readonly status: 'completed'; readonly value: T }
  | { readonly status: 'deadline' | 'cancelled' | 'failed' };

/** Bounds one foreground source/embed operation and forwards caller cancellation. */
export class RecallRequestDeadline {
  static readonly DEFAULT_TIMEOUT_MS = 500;
  static readonly MIN_TIMEOUT_MS = 25;
  static readonly MAX_TIMEOUT_MS = 2_000;

  private readonly expiresAt: number;

  constructor(timeoutMs: number = RecallRequestDeadline.DEFAULT_TIMEOUT_MS) {
    this.expiresAt = Date.now() + RecallRequestDeadline.boundedTimeoutMs(timeoutMs);
  }

  static boundedTimeoutMs(value: number | undefined): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return RecallRequestDeadline.DEFAULT_TIMEOUT_MS;
    return Math.max(RecallRequestDeadline.MIN_TIMEOUT_MS,
      Math.min(RecallRequestDeadline.MAX_TIMEOUT_MS, Math.floor(value)));
  }

  async run<T>(
    operation: (signal: AbortSignal) => Promise<T> | T,
    callerSignal?: AbortSignal,
  ): Promise<RecallRequestOutcome<T>> {
    if (callerSignal?.aborted) return { status: 'cancelled' };
    const remainingMs = this.expiresAt - Date.now();
    if (remainingMs <= 0) return { status: 'deadline' };

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolveInterruption: ((outcome: RecallRequestOutcome<T>) => void) | undefined;
    const interrupted = new Promise<RecallRequestOutcome<T>>(resolve => {
      resolveInterruption = resolve;
    });
    const interrupt = (status: 'deadline' | 'cancelled'): void => {
      if (controller.signal.aborted) return;
      controller.abort();
      resolveInterruption?.({ status });
    };
    const cancel = (): void => interrupt('cancelled');
    if (callerSignal) callerSignal.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => interrupt('deadline'), remainingMs);
    if (callerSignal?.aborted) cancel();

    const work = (async (): Promise<RecallRequestOutcome<T>> => {
      if (controller.signal.aborted) return { status: callerSignal?.aborted ? 'cancelled' : 'deadline' };
      try {
        const value = await operation(controller.signal);
        if (controller.signal.aborted) return { status: callerSignal?.aborted ? 'cancelled' : 'deadline' };
        return { status: 'completed', value };
      } catch {
        return controller.signal.aborted
          ? { status: callerSignal?.aborted ? 'cancelled' : 'deadline' }
          : { status: 'failed' };
      }
    })();

    try {
      return await Promise.race<RecallRequestOutcome<T>>([work, interrupted]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', cancel);
    }
  }
}
