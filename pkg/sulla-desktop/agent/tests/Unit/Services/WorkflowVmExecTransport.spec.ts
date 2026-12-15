// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from 'undici';

import {
  WorkflowRunCredentials,
  type WorkflowRunTokenRepository,
  type WorkflowRunnerIdentity,
} from '../../../../../../services/sulla-workflows/src/WorkflowRunCredentials.js';
import { WorkflowToolGateway } from '../../../../../../services/sulla-workflows/src/WorkflowToolGateway.js';
import { WorkflowVmExecTransport } from '../../../../../../services/sulla-workflows/src/WorkflowVmExecTransport.js';
import { WorkflowToolClient } from '../../../../../../services/sulla-workflows/src/toolClient.js';

class ActiveRunRepository implements WorkflowRunTokenRepository {
  private tokenHash = '';

  constructor(private readonly identity: WorkflowRunnerIdentity) {}

  async create(tokenHash: string): Promise<void> {
    this.tokenHash = tokenHash;
  }

  async findActive(tokenHash: string): Promise<WorkflowRunnerIdentity | null> {
    return tokenHash === this.tokenHash ? this.identity : null;
  }
}

type CapturedRequestInit = RequestInit & { dispatcher?: Agent };

const identity: WorkflowRunnerIdentity = {
  executionId: 'fixture-execution', issuer: 'urn:sulla:desktop', subject: 'fixture-owner', authorityId: null, organizationId: null,
};

function captureTimeouts(): { timeouts: number[]; signals: AbortSignal[] } {
  const timeouts: number[] = [];
  const signals: AbortSignal[] = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds: number) => {
    timeouts.push(milliseconds);
    const signal = new AbortController().signal;
    signals.push(signal);
    return signal;
  });
  return { timeouts, signals };
}

describe('workflow VM exec HTTP transport', () => {
  afterEach(() => vi.restoreAllMocks());

  // Story: Jonathon's scheduled VM command can run for its requested horizon across the manager-to-tool-service HTTP hop
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3848
  // Catches: the gateway using the ordinary dispatcher or 120-second signal, or forwarding legacy exec without an explicit VM target
  it('gives gateway VM exec its reusable dispatcher and total command-aware signal', async() => {
    const credentials = new WorkflowRunCredentials(new ActiveRunRepository(identity), Buffer.alloc(32, 7));
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    const dispatcher = { fixture: 'long-http-dispatcher' } as unknown as Agent;
    const transport = new WorkflowVmExecTransport(dispatcher);
    const { timeouts, signals } = captureTimeouts();
    const requests: CapturedRequestInit[] = [];
    const gateway = new WorkflowToolGateway(credentials, 'http://tool-api.test', async(_input, init) => {
      requests.push((init ?? {}) as CapturedRequestInit);
      return Response.json({ accepted: true });
    }, transport);

    await gateway.forward(runnerCredential, 'meta', 'exec', { command: 'printf plain', timeout: 580 });
    await gateway.forward(runnerCredential, 'meta', 'exec', { params: { command: 'printf wrapped', timeout: 580 } });

    expect(timeouts).toEqual([590_000, 590_000]);
    expect(requests.map(request => request.signal)).toEqual(signals);
    expect(requests.map(request => request.dispatcher)).toEqual([dispatcher, dispatcher]);
    expect(requests.map(request => JSON.parse(String(request.body)))).toEqual([
      { command: 'printf plain', timeout: 580, target: 'vm' },
      { command: 'printf wrapped', timeout: 580, target: 'vm' },
    ]);
  });

  // Story: Jonathon's scheduled VM command can run for its requested horizon across the runner-to-manager HTTP hop
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3848
  // Catches: the workflow runner losing the long dispatcher, response-body headroom, total signal, or implicit legacy VM target
  it('gives runner VM exec its reusable dispatcher and bounded response-body signal', async() => {
    const dispatcher = { fixture: 'long-http-dispatcher' } as unknown as Agent;
    const transport = new WorkflowVmExecTransport(dispatcher);
    const { timeouts, signals } = captureTimeouts();
    const requests: CapturedRequestInit[] = [];
    const client = new WorkflowToolClient('fixture-token', async(_input, init) => {
      requests.push((init ?? {}) as CapturedRequestInit);
      return Response.json({ result: { accepted: true } });
    }, transport);

    await client.call('exec', { command: 'printf plain', timeout: 580 });
    await client.call('meta/exec', { params: { command: 'printf wrapped', timeout: 580 } });

    expect(timeouts).toEqual([620_000, 620_000]);
    expect(requests.map(request => request.signal)).toEqual(signals);
    expect(requests.map(request => request.dispatcher)).toEqual([dispatcher, dispatcher]);
    expect(requests.map(request => JSON.parse(String(request.body)))).toEqual([
      { command: 'printf plain', timeout: 580, target: 'vm' },
      { command: 'printf wrapped', timeout: 580, target: 'vm' },
    ]);
  });

  // Story: Jonathon's existing non-VM workflow tools keep their established HTTP behavior while VM exec receives longer bounds
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3848
  // Catches: VM transport options or target rewriting leaking into explicit container exec or unrelated tools
  it('leaves explicit non-VM exec and unrelated tool calls unchanged', async() => {
    const credentials = new WorkflowRunCredentials(new ActiveRunRepository(identity), Buffer.alloc(32, 8));
    const runnerCredential = await credentials.issueRunnerCredential(identity.executionId);
    const dispatcher = { fixture: 'long-http-dispatcher' } as unknown as Agent;
    const transport = new WorkflowVmExecTransport(dispatcher);
    const { timeouts } = captureTimeouts();
    const gatewayRequests: CapturedRequestInit[] = [];
    const gateway = new WorkflowToolGateway(credentials, 'http://tool-api.test', async(_input, init) => {
      gatewayRequests.push((init ?? {}) as CapturedRequestInit);
      return Response.json({ accepted: true });
    }, transport);
    const runnerRequests: CapturedRequestInit[] = [];
    const client = new WorkflowToolClient('fixture-token', async(_input, init) => {
      runnerRequests.push((init ?? {}) as CapturedRequestInit);
      return Response.json({ result: { accepted: true } });
    }, transport);

    const containerExec = { target: 'container', command: 'printf local', timeout: 580 };
    const unrelated = { query: 'fixture', timeout: 580 };
    await gateway.forward(runnerCredential, 'meta', 'exec', containerExec);
    await gateway.forward(runnerCredential, 'memory', 'search', unrelated);
    await client.call('meta/exec', containerExec);
    await client.call('memory/search', unrelated);

    expect(timeouts).toEqual([120_000, 120_000]);
    expect(gatewayRequests.map(request => request.dispatcher)).toEqual([undefined, undefined]);
    expect(runnerRequests.map(request => request.dispatcher)).toEqual([undefined, undefined]);
    expect([...gatewayRequests, ...runnerRequests].map(request => JSON.parse(String(request.body)))).toEqual([
      containerExec, unrelated, containerExec, unrelated,
    ]);
  });
});
