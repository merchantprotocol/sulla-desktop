// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Timer functions, swappable in tests. */
export interface DeadlineScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Production timers. unref() so a parked task never keeps the process alive. */
export class NodeDeadlineScheduler implements DeadlineScheduler {
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clearTimeout(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

/**
 * The long safety timer of one no_progress_park. It is not a model wake: when
 * it expires the parked task settles as blocked without another model call,
 * so its manager always eventually gets a result. A genuinely new event,
 * a return or a stop ends the wait first; dispose() then cancels the timer.
 */
export class NoProgressParkDeadline {
  static readonly DEFAULT_MS = 45 * 60_000;

  private readonly controller = new AbortController();
  private readonly handle: unknown;
  private settled = false;

  constructor(
    readonly ms: number = NoProgressParkDeadline.DEFAULT_MS,
    private readonly scheduler: DeadlineScheduler = new NodeDeadlineScheduler(),
  ) {
    this.handle = scheduler.setTimeout(() => this.controller.abort(), ms);
  }

  /** Aborts when the deadline passes; pass it (combined with the task's stop signal) to the wake wait. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  expired(): boolean {
    return this.controller.signal.aborted;
  }

  dispose(): void {
    if (this.settled) return;
    this.settled = true;
    this.scheduler.clearTimeout(this.handle);
  }
}
