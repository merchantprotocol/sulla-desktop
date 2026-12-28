// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { fetch as undiciFetch } from 'undici';

import { WorkflowRunCredentials } from './WorkflowRunCredentials.js';
import { WorkflowToolTargetError, WorkflowToolTargetResolver, type WorkflowToolTarget } from './WorkflowToolTargetResolver.js';
import { WorkflowVmExecTransport } from './WorkflowVmExecTransport.js';

/**
 * Forwards an authenticated workflow runner's tool call to Desktop's tool API.
 *
 * The `category/tool` from the URL is canonicalized FIRST (PLAN W4 / must-fix
 * 5): the capability is minted for, the VM-exec request policy is evaluated on,
 * and the request is sent to the canonical manifest target. Desktop verifies the
 * capability against that same target, so an alias such as `agents/spawn_agent`
 * or `browser/browser_wait` no longer ends in "Bearer capability does not match
 * the requested tool". Unresolvable names are answered here with HTTP 400 and a
 * clear message instead of a 403 from Desktop.
 */
export class WorkflowToolGateway {
  constructor(
    private readonly credentials: WorkflowRunCredentials,
    private readonly toolApiUrl: string,
    private readonly request: typeof fetch = undiciFetch as unknown as typeof fetch,
    private readonly vmExecTransport: WorkflowVmExecTransport = new WorkflowVmExecTransport(),
    private readonly targets: WorkflowToolTargetResolver = new WorkflowToolTargetResolver(),
  ) {}

  async forward(runnerCredential: string, category: string, tool: string, input: unknown): Promise<Response | null> {
    const runner = await this.credentials.authenticateRunner(runnerCredential);
    if (!runner) return null;

    let target: WorkflowToolTarget;
    try {
      target = this.targets.resolveParts(category, tool);
    } catch (error) {
      if (!(error instanceof WorkflowToolTargetError)) throw error;
      return new Response(JSON.stringify({ error: error.message, code: 'unknown_tool', suggestions: error.suggestions }), {
        status:  400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const requestPolicy = this.vmExecTransport.requestPolicy(target.category, target.tool, input, 'gateway');
    const capability = this.credentials.issueToolCapability(runner, target.scope, {
      ttlSeconds: requestPolicy.isVmExec ? WorkflowRunCredentials.VM_EXEC_CAPABILITY_TTL_SECONDS : WorkflowRunCredentials.TOOL_CAPABILITY_TTL_SECONDS,
    });
    const fetchOptions = requestPolicy.fetchOptions;
    return this.request(`${ this.toolApiUrl }/v1/tools/internal/${ encodeURIComponent(target.category) }/${ encodeURIComponent(target.tool) }/call`, {
      method:  'POST',
      headers: {
        'Content-Type':               'application/json',
        Authorization:                `Bearer ${ capability }`,
        'X-Sulla-Workflow-Execution': runner.executionId,
        ...(requestPolicy.isVmExec ? { 'X-Sulla-Workflow-Runner-Credential': runnerCredential } : {}),
      },
      body:     JSON.stringify(requestPolicy.forwardedInput ?? {}),
      redirect: 'error',
      signal:   fetchOptions?.signal ?? AbortSignal.timeout(WorkflowVmExecTransport.DEFAULT_TIMEOUT_MS),
      ...(fetchOptions ?? {}),
    });
  }
}
