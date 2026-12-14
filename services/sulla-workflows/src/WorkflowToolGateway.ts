// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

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

    const capability = this.credentials.issueToolCapability(runner, `${ category }/${ tool }`);
    const args = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
    const isVmExec = category === 'meta' && tool === 'exec' && args?.target === 'vm';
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
