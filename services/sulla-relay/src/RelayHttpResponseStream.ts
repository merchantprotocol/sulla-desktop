// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { HUMAN_WAIT_HEADER, HUMAN_WAIT_HEARTBEAT_MS } from '../../../packages/runtime-protocol/src/humanWaitHeartbeat.js';

/** Minimal HTTP response surface required by RelayHttpResponseStream (compatible with http.ServerResponse). */
export interface RelayHttpResponse {
  readonly headersSent: boolean;
  readonly writableEnded: boolean;
  readonly destroyed?: boolean;
  readonly writable?: boolean;
  writeHead(statusCode: number, headers: Record<string, string | number>): unknown;
  write(chunk: string): unknown;
  end(chunk?: string): unknown;
}

/** Injectable interval timer surface for deterministic testing. */
export interface RelayResponseStreamTimers {
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface RelayHttpResponseStreamOptions {
  timers?:      RelayResponseStreamTimers;
  heartbeatMs?: number;
}

const DEFAULT_STREAM_TIMERS: RelayResponseStreamTimers = {
  setInterval:   (callback, ms) => setInterval(callback, ms),
  clearInterval: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

const BASE_JSON_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type':  'application/json',
  'Cache-Control': 'no-store',
};

/**
 * Manages a single relay HTTP tool-call response stream.
 *
 * Normally sends one buffered JSON response with the final HTTP status code.
 * When Desktop reports a human approval wait, commits HTTP 200 with
 * `x-sulla-human-wait: 1` and emits periodic single-space JSON whitespace
 * heartbeats until `sendResult()` writes the final JSON body and ends the
 * stream (including across post-resume tool work so the caller's rolling idle
 * limit does not abort long post-approval work).
 */
export class RelayHttpResponseStream {
  private readonly timers: RelayResponseStreamTimers;
  private readonly heartbeatMs: number;
  private heartbeatTimer: unknown;
  private streaming = false;
  private ended = false;

  constructor(
    private readonly response: RelayHttpResponse,
    options: RelayHttpResponseStreamOptions = {},
  ) {
    this.timers = options.timers ?? DEFAULT_STREAM_TIMERS;
    this.heartbeatMs = options.heartbeatMs ?? HUMAN_WAIT_HEARTBEAT_MS;
  }

  /** Whether HTTP 200 human-wait streaming mode has been committed. */
  get isHumanWaitStreaming(): boolean {
    return this.streaming;
  }

  /** Whether the underlying response is already ended or destroyed. */
  get isEnded(): boolean {
    return this.ended || this.response.writableEnded || this.response.destroyed === true;
  }

  /**
   * Idempotently commits HTTP 200 with the human-wait header, flushes an
   * immediate whitespace byte, and emits periodic whitespace heartbeats until
   * `sendResult()` or `dispose()`.
   */
  enterHumanWait(): void {
    if (this.streaming || this.isEnded || this.response.headersSent) return;
    this.streaming = true;
    this.response.writeHead(200, {
      ...BASE_JSON_HEADERS,
      [HUMAN_WAIT_HEADER]: '1',
    });
    if (!this.writeWhitespace()) return;
    this.heartbeatTimer = this.timers.setInterval(() => {
      if (!this.writeWhitespace()) this.dispose();
    }, this.heartbeatMs);
  }

  /**
   * Idempotently finishes the HTTP response with JSON `body`.
   * Stops any active heartbeat timer; preserves HTTP 200 streaming mode if
   * headers were already committed (the caller decodes `body.error` on 200).
   */
  sendResult(statusCode: number, body: unknown): void {
    this.dispose();
    if (this.isEnded) return;
    this.ended = true;
    const encoded = JSON.stringify(body);
    if (!this.streaming && !this.response.headersSent) {
      this.response.writeHead(statusCode, { ...BASE_JSON_HEADERS });
    }
    this.response.end(encoded);
  }

  /** Clears any active heartbeat interval timer. */
  dispose(): void {
    if (this.heartbeatTimer !== undefined) {
      this.timers.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private canWrite(): boolean {
    if (this.isEnded) return false;
    if (this.response.writable === false) return false;
    return true;
  }

  private writeWhitespace(): boolean {
    if (!this.canWrite()) return false;
    try {
      this.response.write(' ');
      return true;
    } catch {
      return false;
    }
  }
}
