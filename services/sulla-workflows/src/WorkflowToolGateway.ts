// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ToolRequestArguments } from '../../../packages/runtime-protocol/src/toolRequestArguments.js';

import { WorkflowRunCredentials } from './WorkflowRunCredentials.js';

export class WorkflowToolGateway {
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
      signal:   AbortSignal.timeout(120_000),
    });
  }
}
