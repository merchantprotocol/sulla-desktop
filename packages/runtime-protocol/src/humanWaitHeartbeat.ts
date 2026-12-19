// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shared human-wait deadline and streaming heartbeat protocol used across
 * Desktop (`DesktopExecutorRoute`, `RelayToolTunnel`), `sulla-relay`, and
 * `sulla-tools` (`HttpDesktopExecutor`, `RelayDesktopExecutor`).
 *
 * The Desktop pauses a tool's deadline while the call waits on a human
 * approval. The caller cannot see that pause inside one HTTP request, so the
 * server tells it: once a human wait starts it sends the response headers with
 * HUMAN_WAIT_HEADER and then a whitespace heartbeat (valid leading JSON
 * whitespace) until the final JSON body. The caller then switches from the
 * fixed work deadline to a rolling idle limit bounded by an absolute hard cap.
 */
export const HUMAN_WAIT_HEADER = 'x-sulla-human-wait';
export const HUMAN_WAIT_HEARTBEAT_MS = 15_000;
export const HUMAN_WAIT_IDLE_LIMIT_MS = 60_000;
export const HUMAN_WAIT_HARD_CAP_MS = 35 * 60_000;

export interface RequestDeadlineTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export type DeadlineTimers = RequestDeadlineTimers;

/** Lets a tool mark the part of its call that waits on a human decision. */
export interface HumanWaitScope {
  whileWaitingOnHuman<T>(work: Promise<T>): Promise<T>;
}

/** Told when a call starts waiting on a human, so the transport can tell its caller. */
export interface HumanWaitListener {
  humanWaitStarted(): void;
}

const SYSTEM_TIMERS: RequestDeadlineTimers = {
  set:   (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * A tool-call deadline that only counts the tool's own work. Time spent waiting
 * on a human approval or decision is not charged against the budget (Jonathon:
 * waiting on the human never gets a worker killed). The wait itself still ends
 * on the decision, the caller's own stop/abort, or the decision's expiry.
 */
export class HumanWaitAwareDeadline implements HumanWaitScope {
  private readonly controller = new AbortController();
  private remainingMs: number;
  private armedAt = 0;
  private timer: unknown;
  private humanWaits = 0;
  private disposed = false;

  constructor(
    budgetMs: number,
    private readonly clock: () => number = Date.now,
    private readonly timers: DeadlineTimers = SYSTEM_TIMERS,
    private readonly listener?: HumanWaitListener,
  ) {
    this.remainingMs = Math.max(0, budgetMs);
    this.arm();
  }

  /** Aborts once the tool's own work has used the whole budget. */
  get signal(): AbortSignal { return this.controller.signal }

  async whileWaitingOnHuman<T>(work: Promise<T>): Promise<T> {
    this.pause();
    try {
      return await work;
    } finally {
      this.resume();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (this.disposed || this.controller.signal.aborted) return;
    this.armedAt = this.clock();
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      this.controller.abort(new Error('Tool deadline exceeded'));
    }, this.remainingMs);
  }

  private pause(): void {
    if (this.disposed || this.humanWaits++ > 0 || this.controller.signal.aborted) return;
    this.clearTimer();
    this.remainingMs = Math.max(0, this.remainingMs - (this.clock() - this.armedAt));
    this.listener?.humanWaitStarted();
  }

  private resume(): void {
    if (--this.humanWaits > 0) return;
    this.arm();
  }
}

/**
 * The caller's deadline for one Desktop/relay executor request: the fixed tool
 * deadline until the server reports a human wait, then a rolling idle limit
 * that every received chunk renews, bounded by an absolute hard ceiling so a
 * stuck emitter cannot hold an HTTP request open forever.
 */
export class HumanWaitAwareRequestDeadline {
  private readonly controller = new AbortController();
  private timer: unknown;
  private hardCapTimer: unknown;
  private waitingOnHuman = false;
  private hardCapTriggered = false;

  constructor(
    deadlineMs: number,
    private readonly idleLimitMs: number = HUMAN_WAIT_IDLE_LIMIT_MS,
    private readonly timers: RequestDeadlineTimers = SYSTEM_TIMERS,
    private readonly maxHumanWaitMs: number = HUMAN_WAIT_HARD_CAP_MS,
  ) {
    this.schedule(deadlineMs);
  }

  get signal(): AbortSignal { return this.controller.signal }

  /** Whether the server reported that this call waited on a human. */
  get humanWaitReported(): boolean { return this.waitingOnHuman }

  /** Whether the absolute human-wait hard cap aborted this request. */
  get hardCapExceeded(): boolean { return this.hardCapTriggered }

  /** The response headers arrived. */
  headers(headers: { get(name: string): string | null }): void {
    if (headers.get(HUMAN_WAIT_HEADER)?.trim() !== '1' || this.waitingOnHuman || this.controller.signal.aborted) return;
    this.waitingOnHuman = true;
    this.schedule(this.idleLimitMs);
    this.armHardCap();
  }

  /** A body chunk (heartbeat or result) arrived. */
  received(): void {
    if (this.waitingOnHuman) this.schedule(this.idleLimitMs);
  }

  dispose(): void {
    this.clearIdleTimer();
    this.clearHardCapTimer();
  }

  /** Reads the whole body, renewing the idle limit on every chunk. */
  async readBody(
    response: { body: ReadableStream<Uint8Array> | null; text(): Promise<string> },
    signal?: AbortSignal,
  ): Promise<string> {
    if (!response.body) return response.text();
    const effectiveSignal = signal ? AbortSignal.any([this.controller.signal, signal]) : this.controller.signal;
    if (effectiveSignal.aborted) {
      await response.body.cancel().catch(() => undefined);
      throw effectiveSignal.reason ?? new DOMException('This operation was aborted', 'AbortError');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const onAbort = () => { void reader.cancel(effectiveSignal.reason).catch(() => undefined) };
    effectiveSignal.addEventListener('abort', onAbort, { once: true });
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (effectiveSignal.aborted) {
          throw effectiveSignal.reason ?? new DOMException('This operation was aborted', 'AbortError');
        }
        if (done) break;
        this.received();
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    } finally {
      effectiveSignal.removeEventListener('abort', onAbort);
      try { reader.releaseLock() } catch { /* reader already released */ }
    }
  }

  private schedule(ms: number): void {
    if (this.controller.signal.aborted) return;
    this.clearIdleTimer();
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      this.clearHardCapTimer();
      this.controller.abort();
    }, Math.max(0, ms));
  }

  private armHardCap(): void {
    if (this.controller.signal.aborted || this.hardCapTimer !== undefined) return;
    this.hardCapTimer = this.timers.set(() => {
      this.hardCapTimer = undefined;
      this.hardCapTriggered = true;
      this.clearIdleTimer();
      this.controller.abort();
    }, Math.max(0, this.maxHumanWaitMs));
  }

  private clearIdleTimer(): void {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  private clearHardCapTimer(): void {
    if (this.hardCapTimer !== undefined) this.timers.clear(this.hardCapTimer);
    this.hardCapTimer = undefined;
  }
}
