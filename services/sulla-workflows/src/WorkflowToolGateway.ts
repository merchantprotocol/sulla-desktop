// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { fetch as undiciFetch } from 'undici';

import { WorkflowRunCredentials } from './WorkflowRunCredentials.js';
import { WorkflowVmExecTransport } from './WorkflowVmExecTransport.js';

export class WorkflowToolGateway {
  constructor(
    private readonly credentials: WorkflowRunCredentials,
    private readonly toolApiUrl: string,
    private readonly request: typeof fetch = undiciFetch as unknown as typeof fetch,
    private readonly vmExecTransport: WorkflowVmExecTransport = new WorkflowVmExecTransport(),
  ) {}

  async forward(runnerCredential: string, category: string, tool: string, input: unknown): Promise<Response | null> {
    const runner = await this.credentials.authenticateRunner(runnerCredential);
    if (!runner) return null;

    const requestPolicy = this.vmExecTransport.requestPolicy(category, tool, input, 'gateway');
    const capability = this.credentials.issueToolCapability(runner, `${ category }/${ tool }`, {
      ttlSeconds: requestPolicy.isVmExec ? WorkflowRunCredentials.VM_EXEC_CAPABILITY_TTL_SECONDS : WorkflowRunCredentials.TOOL_CAPABILITY_TTL_SECONDS,
    });
    const fetchOptions = requestPolicy.fetchOptions;
    return this.request(`${ this.toolApiUrl }/v1/tools/internal/${ encodeURIComponent(category) }/${ encodeURIComponent(tool) }/call`, {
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
