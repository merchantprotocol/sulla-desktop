// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

interface ScheduledTimeout {
  callback: () => void;
  dueAt: number;
}

/** Manual timer port that reproduces Node's 1 ms clamp for oversized delays. */
export class NodeTimeoutHarness {
  private readonly scheduled = new Map<ReturnType<typeof setTimeout>, ScheduledTimeout>();
  readonly requestedDelays: number[] = [];
  readonly setTimer: typeof setTimeout;
  readonly clearTimer: typeof clearTimeout;

  constructor(private readonly now: () => number, private readonly setTime: (time: number) => void) {
    this.setTimer = ((callback: (...args: any[]) => void, delay?: number) => {
      const requestedDelay = Number(delay ?? 0);
      const actualDelay = requestedDelay > MAX_TIMER_DELAY_MS ? 1 : Math.max(1, requestedDelay);
      const handle = { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>;
      this.requestedDelays.push(requestedDelay);
      this.scheduled.set(handle, { callback: () => callback(), dueAt: this.now() + actualDelay });
      return handle;
    }) as typeof setTimeout;
    this.clearTimer = ((handle: ReturnType<typeof setTimeout>) => {
      this.scheduled.delete(handle);
    }) as typeof clearTimeout;
  }

  async fireNext(): Promise<void> {
    const next = [...this.scheduled.entries()].sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
    if (!next) throw new Error('No scheduled timeout to fire');
    const [handle, timeout] = next;
    this.scheduled.delete(handle);
    this.setTime(timeout.dueAt);
    timeout.callback();
  }
}
