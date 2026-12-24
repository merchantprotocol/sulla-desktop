// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Agent } from 'undici';

import { ToolRequestArguments } from '../../../packages/runtime-protocol/src/toolRequestArguments.js';

export type WorkflowVmExecHttpHop = 'gateway' | 'runner';

export interface WorkflowVmExecFetchOptions {
  dispatcher: Agent;
  redirect: 'error';
  signal: AbortSignal;
}

export interface WorkflowToolRequestPolicy {
  isVmExec: boolean;
  forwardedInput: unknown;
  fetchOptions?: WorkflowVmExecFetchOptions;
}

/**
 * Applies extended HTTP transport budgets only to authenticated workflow VM exec calls.
 * The Agent is owned by the long-lived caller and reused across requests; the per-request
 * AbortSignal remains the total elapsed-time bound, including headers and response body.
 */
export class WorkflowVmExecTransport {
  static readonly DEFAULT_TIMEOUT_MS = 120_000;
  private static readonly MIN_EXEC_TIMEOUT_MS = 1_000;
  private static readonly MAX_EXEC_TIMEOUT_MS = 4 * 60 * 60_000;
  /** Manager-to-tool-service HTTP deadline headroom beyond the normalized VM command bound. */
  private static readonly GATEWAY_HEADROOM_MS = 10_000;
  /** Runner-to-manager headroom for the gateway deadline and the bounded response body. */
  private static readonly RUNNER_RESPONSE_HEADROOM_MS = 30_000;
  /** Must exceed the maximum per-hop AbortSignal budget so Undici never wins that race. */
  private static readonly DISPATCHER_TIMEOUT_MS = 4 * 60 * 60_000 + 60_000;

  constructor(private readonly dispatcher: Agent = new Agent({
    headersTimeout: WorkflowVmExecTransport.DISPATCHER_TIMEOUT_MS,
    bodyTimeout:    WorkflowVmExecTransport.DISPATCHER_TIMEOUT_MS,
  })) {}

  requestPolicy(category: string, tool: string, input: unknown, hop: WorkflowVmExecHttpHop): WorkflowToolRequestPolicy {
    // Match the tool API's own request-envelope handling for both wrapped and plain inputs.
    const args = ToolRequestArguments.normalize(input);
    const isNativeExec = category === 'meta' && tool === 'exec';
    // The authenticated workflow tool API runs unbound from agent containers, so
    // legacy native exec already uses Desktop's guest shell (runInGuest: true).
    // Make that same effective target explicit for its scoped credential and
    // transport budget; do not override an explicitly supplied target.
    const legacyGuestExec = isNativeExec && (args.target === undefined || args.target === null);
    const isVmExec = isNativeExec && (args.target === 'vm' || legacyGuestExec);
    if (!isVmExec) return { isVmExec: false, forwardedInput: input };

    const gatewayTimeoutMs = this.gatewayTimeoutMs(args);
    const timeoutMs = hop === 'runner'
      ? gatewayTimeoutMs + WorkflowVmExecTransport.RUNNER_RESPONSE_HEADROOM_MS
      : gatewayTimeoutMs;

    return {
      isVmExec: true,
      forwardedInput: legacyGuestExec ? { ...args, target: 'vm' } : input,
      fetchOptions: {
        dispatcher: this.dispatcher,
        redirect:   'error',
        signal:     AbortSignal.timeout(timeoutMs),
      },
    };
  }

  private gatewayTimeoutMs(args: Record<string, unknown>): number {
    const rawTimeout = args.timeout;
    let execTimeoutMs = WorkflowVmExecTransport.DEFAULT_TIMEOUT_MS;
    if (rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== '') {
      const timeout = typeof rawTimeout === 'number' ? rawTimeout : Number(rawTimeout);
      if (Number.isFinite(timeout) && timeout > 0) {
        const requestedMs = timeout < WorkflowVmExecTransport.MIN_EXEC_TIMEOUT_MS ? timeout * 1_000 : timeout;
        execTimeoutMs = Math.min(
          WorkflowVmExecTransport.MAX_EXEC_TIMEOUT_MS,
          Math.max(WorkflowVmExecTransport.MIN_EXEC_TIMEOUT_MS, requestedMs),
        );
      }
    }

    // This bounds the HTTP hop, not the VM command's own execution deadline.
    return Math.max(
      WorkflowVmExecTransport.DEFAULT_TIMEOUT_MS,
      execTimeoutMs + WorkflowVmExecTransport.GATEWAY_HEADROOM_MS,
    );
  }
}
