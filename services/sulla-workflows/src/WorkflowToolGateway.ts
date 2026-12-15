// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ToolRequestArguments } from '../../../packages/runtime-protocol/src/toolRequestArguments.js';

import { WorkflowRunCredentials } from './WorkflowRunCredentials.js';

export class WorkflowToolGateway {
  private static readonly DEFAULT_TIMEOUT_MS = 120_000;
  private static readonly MIN_EXEC_TIMEOUT_MS = 1_000;
  private static readonly MAX_EXEC_TIMEOUT_MS = 4 * 60 * 60_000;
  // The tool API already adds 5 s before its own deadline; leave another 5 s
  // for its response to return through this manager gateway.
  private static readonly VM_EXEC_TRANSPORT_HEADROOM_MS = 10_000;

  constructor(
    private readonly credentials: WorkflowRunCredentials,
    private readonly toolApiUrl: string,
    private readonly request: typeof fetch = fetch,
  ) {}

  async forward(runnerCredential: string, category: string, tool: string, input: unknown): Promise<Response | null> {
    const runner = await this.credentials.authenticateRunner(runnerCredential);
    if (!runner) return null;

    // Read arguments exactly as the Desktop tool API will (it unwraps a lone
    // `{ params: {...} }` envelope), so both call shapes get the same decision.
    const args = ToolRequestArguments.normalize(input);
    const isVmExec = category === 'meta' && tool === 'exec' && args.target === 'vm';
    const timeoutMs = this.requestTimeoutMs(args, isVmExec);
    const capability = this.credentials.issueToolCapability(runner, `${ category }/${ tool }`, {
      ttlSeconds: isVmExec ? WorkflowRunCredentials.VM_EXEC_CAPABILITY_TTL_SECONDS : WorkflowRunCredentials.TOOL_CAPABILITY_TTL_SECONDS,
    });
    return this.request(`${ this.toolApiUrl }/v1/tools/internal/${ encodeURIComponent(category) }/${ encodeURIComponent(tool) }/call`, {
      method:  'POST',
      headers: {
        'Content-Type':               'application/json',
        Authorization:                `Bearer ${ capability }`,
        'X-Sulla-Workflow-Execution': runner.executionId,
        ...(isVmExec ? { 'X-Sulla-Workflow-Runner-Credential': runnerCredential } : {}),
      },
      body:     JSON.stringify(input ?? {}),
      redirect: 'error',
      signal:   AbortSignal.timeout(timeoutMs),
    });
  }

  /** Preserve Desktop's bounded VM-exec timeout, leaving a little room for the tool response to cross the gateway. */
  private requestTimeoutMs(args: Record<string, unknown>, isVmExec: boolean): number {
    if (!isVmExec) return WorkflowToolGateway.DEFAULT_TIMEOUT_MS;

    const rawTimeout = args.timeout;
    let execTimeoutMs = WorkflowToolGateway.DEFAULT_TIMEOUT_MS;
    if (rawTimeout !== undefined && rawTimeout !== null && rawTimeout !== '') {
      const timeout = typeof rawTimeout === 'number' ? rawTimeout : Number(rawTimeout);
      if (Number.isFinite(timeout) && timeout > 0) {
        const requestedMs = timeout < WorkflowToolGateway.MIN_EXEC_TIMEOUT_MS ? timeout * 1_000 : timeout;
        execTimeoutMs = Math.min(
          WorkflowToolGateway.MAX_EXEC_TIMEOUT_MS,
          Math.max(WorkflowToolGateway.MIN_EXEC_TIMEOUT_MS, requestedMs),
        );
      }
    }

    return Math.max(
      WorkflowToolGateway.DEFAULT_TIMEOUT_MS,
      execTimeoutMs + WorkflowToolGateway.VM_EXEC_TRANSPORT_HEADROOM_MS,
    );
  }
}
