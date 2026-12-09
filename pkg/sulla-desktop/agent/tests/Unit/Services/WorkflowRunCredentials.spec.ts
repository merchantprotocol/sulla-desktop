// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';

import { verifyCapabilityToken } from '../../../../../../packages/runtime-protocol/src/capabilityToken.js';
import {
  WorkflowRunCredentials,
  type WorkflowRunTokenRepository,
  type WorkflowRunnerIdentity,
} from '../../../../../../services/sulla-workflows/src/WorkflowRunCredentials.js';
import { WorkflowToolGateway } from '../../../../../../services/sulla-workflows/src/WorkflowToolGateway.js';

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

    const response = await gateway.forward(runnerCredential, 'memory', 'dream_recent_memories', { query: 'fixture' });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ result: { accepted: true } });
    expect(new URL(requests[0].url).pathname).toBe('/v1/tools/internal/memory/dream_recent_memories/call');
    expect(new Headers(requests[0].init?.headers).get('x-sulla-workflow-execution')).toBe(identity.executionId);
    const bearer = new Headers(requests[0].init?.headers).get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
    await expect(verifyCapabilityToken(bearer, signingKey, { category: 'memory', tool: 'dream_recent_memories' }))
      .resolves.toMatchObject({ workflow_execution_id: identity.executionId });
  });
});
