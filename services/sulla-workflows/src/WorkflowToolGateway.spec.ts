// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { WorkflowRunCredentials } from './WorkflowRunCredentials.js';
import { WorkflowToolGateway } from './WorkflowToolGateway.js';

const runner = { executionId: 'execution-1', workflowId: 'routine' };

class FakeCredentials {
  readonly issued: Array<{ scope: string; ttlSeconds?: number }> = [];

  constructor(private readonly valid = true) {}

  async authenticateRunner(token: string) {
    return this.valid && token === 'runner-credential' ? runner : null;
  }

  issueToolCapability(_identity: unknown, scope: string, options: { ttlSeconds?: number } = {}): string {
    this.issued.push({ scope, ttlSeconds: options.ttlSeconds });
    return `capability-for-${ scope }`;
  }
}

function gatewayWith(credentials = new FakeCredentials()) {
  const request = vi.fn(async(_url: string, _init?: RequestInit) => new Response('{"success":true}', { status: 200 }));
  const gateway = new WorkflowToolGateway(credentials as unknown as WorkflowRunCredentials, 'http://tool-api.test', request as unknown as typeof fetch);
  return { gateway, request, credentials };
}

describe('WorkflowToolGateway canonical targets (S3b #4688)', () => {
  // risk: irreversible side effects — meta/exec keeps VM routing, the short VM TTL and the runner credential.
  it('keeps meta/exec VM-routed after canonicalization', async() => {
    const { gateway, request, credentials } = gatewayWith();

    await gateway.forward('runner-credential', 'meta', 'exec', { command: 'ls' });

    expect(credentials.issued).toEqual([{ scope: 'meta/exec', ttlSeconds: WorkflowRunCredentials.VM_EXEC_CAPABILITY_TTL_SECONDS }]);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe('http://tool-api.test/v1/tools/internal/meta/exec/call');
    const headers = init?.headers as Record<string, string>;
    expect(headers['X-Sulla-Workflow-Runner-Credential']).toBe('runner-credential');
    expect(headers.Authorization).toBe('Bearer capability-for-meta/exec');
    expect(JSON.parse(String(init?.body))).toMatchObject({ command: 'ls', target: 'vm' });
  });

  // risk: permissions — an alias is minted and forwarded as its canonical scope, so Desktop's check matches.
  it.each([
    ['agents', 'spawn_agent', 'meta/spawn_agent'],
    ['browser', 'browser_wait', 'browser/wait'],
  ])('mints %s/%s as %s', async(category, tool, scope) => {
    const { gateway, request, credentials } = gatewayWith();

    await gateway.forward('runner-credential', category, tool, {});

    expect(credentials.issued).toEqual([{ scope, ttlSeconds: WorkflowRunCredentials.TOOL_CAPABILITY_TTL_SECONDS }]);
    expect(request.mock.calls[0][0]).toBe(`http://tool-api.test/v1/tools/internal/${ scope }/call`);
    expect((request.mock.calls[0][1]?.headers as Record<string, string>)['X-Sulla-Workflow-Runner-Credential']).toBeUndefined();
  });

  // risk: permissions — an unknown tool is answered 400 with no capability and no upstream call.
  it('answers an unknown tool with HTTP 400 unknown_tool', async() => {
    const { gateway, request, credentials } = gatewayWith();

    const response = await gateway.forward('runner-credential', 'github', 'wait', {});

    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({ code: 'unknown_tool' });
    expect(credentials.issued).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  // risk: permissions — an invalid runner credential is refused before resolution.
  it('returns null for an invalid runner credential', async() => {
    const { gateway, request, credentials } = gatewayWith(new FakeCredentials(false));

    await expect(gateway.forward('runner-credential', 'meta', 'exec', {})).resolves.toBeNull();
    expect(credentials.issued).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });
});
