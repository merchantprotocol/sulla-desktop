// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Direct Desktop executor hop (sulla-tools -> /internal/desktop-executor).
 *
 * The Desktop pauses a tool's deadline while the call waits on a human
 * approval. The caller cannot see that pause inside one HTTP request, so the
 * Desktop tells it: once a human wait starts it sends the response headers with
 * HUMAN_WAIT_HEADER and then a whitespace heartbeat (valid leading JSON
 * whitespace) until the final JSON body. The caller then stops counting the
 * fixed deadline and only gives up when the heartbeat stops.
 */
export const HUMAN_WAIT_HEADER = 'x-sulla-human-wait';
export const HUMAN_WAIT_HEARTBEAT_MS = 15_000;
export const HUMAN_WAIT_IDLE_LIMIT_MS = 60_000;

export interface RequestDeadlineTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const SYSTEM_TIMERS: RequestDeadlineTimers = {
  set:   (callback, ms) => setTimeout(callback, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The caller's deadline for one Desktop executor request: the fixed tool
 * deadline until the Desktop reports a human wait, then an idle limit that
 * every received chunk renews.
 */
export class HumanWaitAwareRequestDeadline {
  private readonly controller = new AbortController();
  private timer: unknown;
  private waitingOnHuman = false;

  constructor(
    deadlineMs: number,
    private readonly idleLimitMs: number = HUMAN_WAIT_IDLE_LIMIT_MS,
    private readonly timers: RequestDeadlineTimers = SYSTEM_TIMERS,
  ) {
    this.schedule(deadlineMs);
  }

  get signal(): AbortSignal { return this.controller.signal }

  /** Whether the Desktop reported that this call waited on a human. */
  get humanWaitReported(): boolean { return this.waitingOnHuman }

  /** The response headers arrived. */
  headers(headers: { get(name: string): string | null }): void {
    if (!headers.get(HUMAN_WAIT_HEADER)) return;
    this.waitingOnHuman = true;
    this.schedule(this.idleLimitMs);
  }

  /** A body chunk (heartbeat or result) arrived. */
  received(): void {
    if (this.waitingOnHuman) this.schedule(this.idleLimitMs);
  }

  dispose(): void {
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  /** Reads the whole body, renewing the idle limit on every chunk. */
  async readBody(response: { body: ReadableStream<Uint8Array> | null; text(): Promise<string> }): Promise<string> {
    if (!response.body) return response.text();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      this.received();
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  }

  private schedule(ms: number): void {
    if (this.controller.signal.aborted) return;
    this.dispose();
    this.timer = this.timers.set(() => {
      this.timer = undefined;
      this.controller.abort();
    }, Math.max(0, ms));
  }
}
