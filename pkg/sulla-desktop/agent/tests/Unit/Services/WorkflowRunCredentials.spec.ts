// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import { verifyCapabilityToken } from '../../../../../../packages/runtime-protocol/src/capabilityToken.js';
import {
  WorkflowRunCredentials,
  type WorkflowRunTokenRepository,
  type WorkflowRunnerIdentity,
} from '../../../../../../services/sulla-workflows/src/WorkflowRunCredentials.js';
import { WorkflowToolGateway } from '../../../../../../services/sulla-workflows/src/WorkflowToolGateway.js';
import { WorkflowVmExecTransport } from '../../../../../../services/sulla-workflows/src/WorkflowVmExecTransport.js';

class InMemoryWorkflowRunTokenRepository implements WorkflowRunTokenRepository {
  private readonly records = new Map<string, { identity: WorkflowRunnerIdentity; active: boolean }>();

  constructor(private readonly identity: WorkflowRunnerIdentity) {}

  async create(tokenHash: string, executionId: string): Promise<void> {
    if (executionId === this.identity.executionId) this.records.set(tokenHash, { identity: this.identity, active: true });
  }

  async findActive(tokenHash: string): Promise<WorkflowRunnerIdentity | null> {
    const record = this.records.get(tokenHash);
    return record?.active ? record.identity : null;
  }

  stopRun(): void {
    for (const record of this.records.values()) record.active = false;
  }
}

describe('workflow runner credentials', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps an active runner authenticated and issues a capability for an undeclared tool', async() => {
    // risk: permissions — a workflow may call tools that no node declared, but only through an active runner credential.
    const identity: WorkflowRunnerIdentity = {
      executionId:    'workflow-run-1',
      issuer:         'urn:sulla:desktop',
      subject:        'fixture-owner',
      authorityId:    null,
      organizationId: null,
    };
    const signingKey = Buffer.from('fixture-workflow-capability-key-0001');
    const repository = new InMemoryWorkflowRunTokenRepository(identity);
    const credentials = new WorkflowRunCredentials(repository, signingKey);
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);

    const issuedAt = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(issuedAt + 2 * 60 * 60 * 1_000);
    const activeRunner = await credentials.authenticateRunner(runnerCredential);
    expect(activeRunner).toEqual(identity);
    const toolCapability = credentials.issueToolCapability(activeRunner!, 'memory/dream_recent_memories');

    await expect(verifyCapabilityToken(toolCapability, signingKey, { category: 'memory', tool: 'dream_recent_memories' }))
      .resolves.toMatchObject({ workflow_execution_id: identity.executionId, scopes: ['memory/dream_recent_memories'] });
  });

  it('rejects the runner credential after its run is no longer active', async() => {
    // risk: permissions — a completed or failed workflow must not keep runner access alive.
    const identity: WorkflowRunnerIdentity = {
      executionId:    'workflow-run-stopped',
      issuer:         'urn:sulla:desktop',
      subject:        'fixture-owner',
      authorityId:    null,
      organizationId: null,
    };
    const repository = new InMemoryWorkflowRunTokenRepository(identity);
    const credentials = new WorkflowRunCredentials(repository, Buffer.alloc(32, 1));
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    repository.stopRun();

    await expect(credentials.authenticateRunner(runnerCredential)).resolves.toBeNull();
  });

  it('forwards a requested tool with a fresh per-call capability', async() => {
    // risk: permissions — the runner may request an undeclared tool, while the tool service still receives an authenticated call.
    const identity: WorkflowRunnerIdentity = {
      executionId:    'workflow-run-tool-gateway',
      issuer:         'urn:sulla:desktop',
      subject:        'fixture-owner',
      authorityId:    null,
      organizationId: null,
    };
    const signingKey = Buffer.alloc(32, 2);
    const credentials = new WorkflowRunCredentials(new InMemoryWorkflowRunTokenRepository(identity), signingKey);
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    const requests: { url: string; init?: RequestInit }[] = [];
    const fakeToolApi: typeof fetch = async(input, init) => {
      requests.push({ url: String(input), init });
      return Response.json({ result: { accepted: true } });
    };
    const gateway = new WorkflowToolGateway(credentials, 'http://tool-api.test', fakeToolApi);

    // S3b (#4688): the gateway answers names missing from the tool catalog with 400, so the fixture uses a real catalog tool.
    const response = await gateway.forward(runnerCredential, 'memory', 'episodic_recall', { query: 'fixture' });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ result: { accepted: true } });
    expect(new URL(requests[0].url).pathname).toBe('/v1/tools/internal/memory/episodic_recall/call');
    expect(new Headers(requests[0].init?.headers).get('x-sulla-workflow-execution')).toBe(identity.executionId);
    const bearer = new Headers(requests[0].init?.headers).get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    await expect(verifyCapabilityToken(bearer, signingKey, { category: 'memory', tool: 'episodic_recall' }))
      .resolves.toMatchObject({ workflow_execution_id: identity.executionId });
  });

  // Story: Jonathon's VM workflow call accepts the same params envelope as Desktop and gets only a short-lived run-scoped capability
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3827 review notes
  // Catches: wrapped VM exec input missing its runner credential or receiving the ordinary one-hour capability
  it('normalizes wrapped VM exec input and bounds its delegated capability to 120 seconds', async() => {
    const identity: WorkflowRunnerIdentity = {
      executionId: 'workflow-run-vm', issuer: 'urn:sulla:desktop', subject: 'fixture-owner', authorityId: null, organizationId: null,
    };
    const signingKey = Buffer.alloc(32, 3);
    const credentials = new WorkflowRunCredentials(new InMemoryWorkflowRunTokenRepository(identity), signingKey);
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    let requestInit: RequestInit | undefined;
    const gateway = new WorkflowToolGateway(credentials, 'http://tool-api.test', async(_input, init) => {
      requestInit = init;
      return Response.json({ accepted: true });
    });
    const issuedAtSeconds = 2_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(issuedAtSeconds * 1_000);

    await gateway.forward(runnerCredential, 'meta', 'exec', { params: { target: 'vm', command: 'printf ok' } });

    const headers = new Headers(requestInit?.headers);
    expect(headers.get('x-sulla-workflow-runner-credential')).toBe(runnerCredential);
    const bearer = headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    await expect(verifyCapabilityToken(bearer, signingKey, { category: 'meta', tool: 'exec' }))
      .resolves.toMatchObject({ workflow_execution_id: identity.executionId, exp: issuedAtSeconds + 120 });
  });

  // Story: Jonathon's completed scheduled run cannot keep using or rotate its VM CLI credential
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3827 review notes
  // Catches: the gateway forwarding a tool call after the repository marks the workflow run inactive
  it('does not forward a VM call after the run stops', async() => {
    const identity: WorkflowRunnerIdentity = {
      executionId: 'workflow-run-ended', issuer: 'urn:sulla:desktop', subject: 'fixture-owner', authorityId: null, organizationId: null,
    };
    const repository = new InMemoryWorkflowRunTokenRepository(identity);
    const credentials = new WorkflowRunCredentials(repository, Buffer.alloc(32, 4));
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    repository.stopRun();
    const request = vi.fn<typeof fetch>();
    const gateway = new WorkflowToolGateway(credentials, 'http://tool-api.test', request);

    await expect(gateway.forward(runnerCredential, 'meta', 'exec', { target: 'vm', command: 'true' })).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  // Story: Jonathon's long-running VM workflow exec commands preserve their configured deadline across both HTTP hops without timing out early
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3843 & PR #3848
  // Catches: runner or gateway HTTP timeouts cutting off a long VM exec command before its configured timeout plus headroom, or omitting target='vm' on legacy guest exec
  it('extends both gateway and runner HTTP deadlines for long VM exec calls and normalizes legacy guest exec target', () => {
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    const transport = new WorkflowVmExecTransport();

    const gatewayPolicy = transport.requestPolicy('meta', 'exec', { command: 'long-job', timeout: 300 }, 'gateway');
    const runnerPolicy = transport.requestPolicy('meta', 'exec', { command: 'long-job', timeout: 300 }, 'runner');
    const nonVmPolicy = transport.requestPolicy('meta', 'exec', { target: 'host', command: 'echo hi', timeout: 300 }, 'gateway');

    expect(gatewayPolicy.isVmExec).toBe(true);
    expect(gatewayPolicy.forwardedInput).toEqual({ command: 'long-job', timeout: 300, target: 'vm' });
    expect(runnerPolicy.isVmExec).toBe(true);
    expect(nonVmPolicy.isVmExec).toBe(false);
    expect(nonVmPolicy.fetchOptions).toBeUndefined();
    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 310_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 340_000);
  });

  // Story: Legacy workflow meta/exec calls with target: null normalize to VM exec so they still receive scoped runner credentials and pass Desktop's VM exec security gate
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4351 MF-1
  // Catches: target: null bypassing WorkflowVmExecTransport VM normalization or omitting the scoped runner credential on gateway forwarding
  it('treats target: null as legacy guest exec in both transport policy and gateway forwarding', async() => {
    const transport = new WorkflowVmExecTransport();
    const plainNullPolicy = transport.requestPolicy('meta', 'exec', { target: null, command: 'printf ok', timeout: 300 }, 'gateway');
    const wrappedNullPolicy = transport.requestPolicy('meta', 'exec', { params: { target: null, command: 'printf ok' } }, 'gateway');

    expect(plainNullPolicy.isVmExec).toBe(true);
    expect(plainNullPolicy.forwardedInput).toEqual({ target: 'vm', command: 'printf ok', timeout: 300 });
    expect(wrappedNullPolicy.isVmExec).toBe(true);
    expect(wrappedNullPolicy.forwardedInput).toEqual({ target: 'vm', command: 'printf ok' });

    const identity: WorkflowRunnerIdentity = {
      executionId: 'workflow-run-null-target', issuer: 'urn:sulla:desktop', subject: 'fixture-owner', authorityId: null, organizationId: null,
    };
    const signingKey = Buffer.alloc(32, 5);
    const credentials = new WorkflowRunCredentials(new InMemoryWorkflowRunTokenRepository(identity), signingKey);
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    let requestInit: RequestInit | undefined;
    const gateway = new WorkflowToolGateway(credentials, 'http://tool-api.test', async(_input, init) => {
      requestInit = init;
      return Response.json({ accepted: true });
    });
    const issuedAtSeconds = 2_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(issuedAtSeconds * 1_000);

    await gateway.forward(runnerCredential, 'meta', 'exec', { target: null, command: 'printf ok' });

    const headers = new Headers(requestInit?.headers);
    expect(headers.get('x-sulla-workflow-runner-credential')).toBe(runnerCredential);
    expect(JSON.parse(String(requestInit?.body))).toEqual({ target: 'vm', command: 'printf ok' });
    const bearer = headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    await expect(verifyCapabilityToken(bearer, signingKey, { category: 'meta', tool: 'exec' }))
      .resolves.toMatchObject({ workflow_execution_id: identity.executionId, exp: issuedAtSeconds + 120 });
  });
});
