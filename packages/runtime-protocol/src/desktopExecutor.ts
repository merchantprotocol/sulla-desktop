// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolExecutionContext } from './executionContext.js';
import { HUMAN_WAIT_IDLE_LIMIT_MS, HumanWaitAwareRequestDeadline } from './humanWaitHeartbeat.js';
import { ToolDeadlinePolicy } from './toolDeadlinePolicy.js';

export interface ToolResult {
  success: boolean;
  result?: unknown;
  error?:  { code: string; message: string; details?: unknown };
}

export interface DesktopExecuteOptions {
  deadlineMs:      number;
  operationTypes?: readonly string[];
  /** The caller stopped or disconnected: end the call (and any approval wait) now. */
  signal?:         AbortSignal;
  /** Live agent proof for the private Clerk hop only. Never serialize with the tool arguments. */
  clerkToolSession?:  string;
  /** Live agent proof for the private Twilio hop only. Never serialize with the tool arguments. */
  twilioToolSession?: string;
}

export interface DesktopExecutor {
  execute(ctx: ToolExecutionContext, category: string, tool: string, args: unknown, opts: DesktopExecuteOptions): Promise<ToolResult>;
}

export function toolRequestRejectionStatus(code: string | undefined): 400 | 409 | undefined {
  if (code === 'invalid_tool_input') return 400;
  if (code === 'task_inactive') return 409;
}

export interface HttpDesktopExecutorOptions {
  /** How long a call reported as waiting on a human may go without a heartbeat. */
  humanWaitIdleLimitMs?: number;
  fetchImpl?:            typeof fetch;
}

export class HttpDesktopExecutor implements DesktopExecutor {
  private readonly deadlinePolicy = new ToolDeadlinePolicy();
  private readonly fetchImpl: typeof fetch;
  private readonly humanWaitIdleLimitMs: number;

  constructor(private readonly endpoint: string, private readonly bearerToken: string, options: HttpDesktopExecutorOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.humanWaitIdleLimitMs = options.humanWaitIdleLimitMs ?? HUMAN_WAIT_IDLE_LIMIT_MS;
  }

  async execute(ctx: ToolExecutionContext, category: string, tool: string, args: unknown, opts: DesktopExecuteOptions): Promise<ToolResult> {
    // The Desktop owns the tool's own deadline and pauses it while a human decides;
    // once it reports that wait, this side only gives up when its heartbeat stops.
    const deadline = new HumanWaitAwareRequestDeadline(opts.deadlineMs, this.humanWaitIdleLimitMs);
    const startedAt = Date.now();
    try {
      const guardedToolSession = category === 'clerk'
        ? opts.clerkToolSession
        : category === 'twilio'
          ? (opts.twilioToolSession ?? opts.clerkToolSession)
          : undefined;
      const guardedCategory = category === 'clerk' || category === 'twilio';
      const response = await this.fetchImpl(`${ this.endpoint.replace(/\/$/, '') }/internal/desktop-executor/${ encodeURIComponent(category) }/${ encodeURIComponent(tool) }`, {
        method:  'POST',
        headers: {
          'Content-Type':       'application/json',
          Authorization:        `Bearer ${ this.bearerToken }`,
          'X-Sulla-Request-Id': ctx.request_id,
          ...(guardedToolSession ? { 'X-Sulla-Tool-Session': guardedToolSession } : {}),
        },
        ...(guardedCategory ? { redirect: 'error' as const } : {}),
        body:   JSON.stringify({ ctx, args, deadlineMs: opts.deadlineMs }),
        // Closing this request is how the Desktop learns its caller went away (it ends the approval wait).
        signal: opts.signal ? AbortSignal.any([deadline.signal, opts.signal]) : deadline.signal,
      });
      deadline.headers(response.headers);
      const text = await deadline.readBody(response);
      let body: Partial<ToolResult>;
      try {
        body = JSON.parse(text);
      } catch {
        body = { success: false, error: { code: 'invalid_response', message: `Desktop executor returned HTTP ${ response.status }` } };
      }
      if (!response.ok && body?.success !== false) return { success: false, error: { code: 'desktop_unavailable', message: `Desktop executor returned HTTP ${ response.status }` } };
      return body as ToolResult;
    } catch (error) {
      if (opts.signal?.aborted && !deadline.signal.aborted) {
        return { success: false, error: { code: 'caller_gone', message: 'The caller went away before the Desktop tool call finished' } };
      }
      const timeoutHit = deadline.signal.aborted;
      const silentDuringHumanWait = timeoutHit && deadline.humanWaitReported;
      return {
        success: false,
        error: {
          code: timeoutHit ? 'deadline_exceeded' : 'desktop_unavailable',
          message: silentDuringHumanWait
            ? 'Desktop executor stopped responding while the call waited on a human decision'
            : timeoutHit ? 'Desktop executor deadline exceeded' : `Desktop executor unavailable: ${ error instanceof Error ? error.message : String(error) }`,
          ...(timeoutHit ? { details: this.deadlinePolicy.timeoutDetails(tool, opts.deadlineMs, Date.now() - startedAt, opts.operationTypes) } : {}),
        },
      };
    } finally {
      deadline.dispose();
    }
  }
}
