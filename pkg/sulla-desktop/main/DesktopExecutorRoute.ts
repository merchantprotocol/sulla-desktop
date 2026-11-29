// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { HUMAN_WAIT_HEARTBEAT_MS } from '../../../packages/runtime-protocol/src/humanWaitHeartbeat.js';
import { HumanWaitAwareDeadline, type HumanWaitScope } from '@pkg/agent/services/HumanWaitAwareDeadline';

import { DesktopExecutorResponse, type DesktopExecutorHttpResponse, type HeartbeatTimers } from './DesktopExecutorResponse';

/** The HTTP response of one /internal/desktop-executor request. */
export interface DesktopExecutorRouteResponse extends DesktopExecutorHttpResponse {
  once(event: 'close', listener: () => void): unknown;
}

/** The part of a BaseTool the route drives. */
export interface ApprovalAwareTool<TResult> {
  approvalSignal?: AbortSignal;
  humanWaitScope?: HumanWaitScope;
  call(args: unknown): Promise<TResult>;
}

/**
 * /internal/desktop-executor: opens one call per request. The call's deadline
 * covers the tool's own work; a human approval wait pauses it (and tells the
 * caller through the response heartbeat) and ends only on the decision, its
 * expiry, or the caller going away.
 */
export class DesktopExecutorRoute {
  constructor(
    private readonly heartbeatMs: number = HUMAN_WAIT_HEARTBEAT_MS,
    private readonly timers?: HeartbeatTimers,
    private readonly clock: () => number = Date.now,
  ) {}

  open(response: DesktopExecutorRouteResponse): DesktopExecutorCall {
    return new DesktopExecutorCall(response, new DesktopExecutorResponse(response, this.timers, this.heartbeatMs), this.clock);
  }
}

export class DesktopExecutorCall {
  private deadline?: HumanWaitAwareDeadline;
  private readonly callerGone = new AbortController();

  constructor(response: DesktopExecutorRouteResponse, readonly reply: DesktopExecutorResponse, private readonly clock: () => number) {
    // The caller (sulla-tools) closes the request when its own caller stops or disconnects.
    response.once('close', () => { if (!response.writableEnded) this.callerGone.abort() });
  }

  /** Aborts when the caller goes away before the reply was written. */
  get callerSignal(): AbortSignal { return this.callerGone.signal }

  /** Aborts once the tool's own work used its whole budget (undefined before run). */
  get deadlineSignal(): AbortSignal | undefined { return this.deadline?.signal }

  /**
   * Runs the tool with a budget of `deadlineMs` for its own work; rejects with
   * "Desktop executor deadline exceeded" when that runs out.
   */
  run<TResult>(tool: ApprovalAwareTool<TResult>, args: unknown, deadlineMs: number): Promise<TResult> {
    this.deadline?.dispose();
    const deadline = new HumanWaitAwareDeadline(deadlineMs, this.clock, undefined, this.reply);
    this.deadline = deadline;
    tool.approvalSignal = AbortSignal.any([this.callerGone.signal, deadline.signal]);
    tool.humanWaitScope = deadline;
    const deadlineSignal = deadline.signal;
    return Promise.race([
      tool.call(args),
      new Promise<never>((_resolve, reject) => deadlineSignal.addEventListener('abort', () => reject(new Error('Desktop executor deadline exceeded')), { once: true })),
    ]);
  }

  dispose(): void {
    this.reply.stop();
    this.deadline?.dispose();
  }
}
