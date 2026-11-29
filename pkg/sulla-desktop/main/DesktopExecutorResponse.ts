// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { HUMAN_WAIT_HEADER, HUMAN_WAIT_HEARTBEAT_MS } from '../../../packages/runtime-protocol/src/humanWaitHeartbeat.js';

import type { HumanWaitListener } from '@pkg/agent/services/HumanWaitAwareDeadline';

/** The part of an HTTP response this class writes to (Node ServerResponse / Express Response). */
export interface DesktopExecutorHttpResponse {
  readonly headersSent: boolean;
  readonly writableEnded: boolean;
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(chunk?: string): unknown;
}

export interface HeartbeatTimers {
  every(callback: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

const SYSTEM_HEARTBEAT_TIMERS: HeartbeatTimers = {
  every:  (callback, ms) => setInterval(callback, ms),
  cancel: handle => clearInterval(handle as ReturnType<typeof setInterval>),
};

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

/**
 * One /internal/desktop-executor response. Normally a plain JSON reply. When the
 * tool starts waiting on a human decision it commits a 200 with HUMAN_WAIT_HEADER
 * and writes whitespace heartbeats until the final JSON body, so the caller's
 * transport deadline does not cut off the human's approval. The final body still
 * carries success/error; a committed response cannot change its status code.
 */
export class DesktopExecutorResponse implements HumanWaitListener {
  private heartbeat: unknown;

  constructor(
    private readonly response: DesktopExecutorHttpResponse,
    private readonly timers: HeartbeatTimers = SYSTEM_HEARTBEAT_TIMERS,
    private readonly heartbeatMs: number = HUMAN_WAIT_HEARTBEAT_MS,
  ) {}

  /** Whether the caller was told this call is waiting on a human. */
  get streaming(): boolean { return this.heartbeat !== undefined }

  humanWaitStarted(): void {
    if (this.streaming || this.response.headersSent || this.response.writableEnded) return;
    this.response.writeHead(200, { ...JSON_HEADERS, [HUMAN_WAIT_HEADER]: '1' });
    // The first byte flushes the headers so the caller switches deadlines now.
    this.response.write(' ');
    this.heartbeat = this.timers.every(() => {
      if (!this.response.writableEnded) this.response.write(' ');
    }, this.heartbeatMs);
  }

  /** Express-style `status(code).json(body)`, for helpers that reply that way. */
  status(code: number): { json(body: unknown): void } {
    return { json: body => this.send(code, body) };
  }

  send(status: number, body: unknown): void {
    this.stop();
    if (this.response.writableEnded) return;
    if (!this.response.headersSent) this.response.writeHead(status, JSON_HEADERS);
    this.response.end(JSON.stringify(body));
  }

  stop(): void {
    if (this.heartbeat !== undefined) this.timers.cancel(this.heartbeat);
    this.heartbeat = undefined;
  }
}
