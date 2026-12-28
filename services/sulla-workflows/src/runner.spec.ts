// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: a standalone (service-run) workflow fails honestly instead of reporting green (S3b runner wiring)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W1–W4 · PR #4688
// Catches: a failed tool call checkpointed as success, continueOnError ignored, workflow_failed from
//          resolveDecision/completeSubAgent ignored, pre-upgrade response checkpoints answered with '',
//          deterministic responses sent to an agent, typed function inputs stringified.
//
// runner.ts boots on import, so this spec mocks its I/O modules (db, events, tool client, launchers) and
// imports it fresh per test. The real engine (WorkflowPlaybook) and failure handler run unmocked.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';


interface Settled { status: string; error: string | null; playbook: WorkflowPlaybookState }

const harness = vi.hoisted(() => ({
  playbook:  undefined as unknown,
  events:    [] as Array<{ type: string; payload: any; nodeId?: string }>,
  settled:   [] as Array<{ status: string; error: string | null; playbook: any }>,
  toolCall:  (async() => ({ ok: true })) as (tool: string, input: Record<string, unknown>) => Promise<unknown>,
  agentRun:  (async() => ({ output: 'agent output' })) as (agentId: string, prompt: string, label: string) => Promise<{ output: unknown; threadId?: string }>,
  functionRun: (async() => ({ ok: true })) as (ref: string, inputs: Record<string, unknown>) => Promise<unknown>,
  toolCalls: [] as Array<{ tool: string; input: Record<string, unknown> }>,
  agentRuns: [] as Array<{ agentId: string; prompt: string; label: string }>,
  functionRuns: [] as Array<{ ref: string; inputs: Record<string, unknown> }>,
  done:      undefined as undefined | (() => void),
}));

vi.mock('./config.js', () => ({ config: { databaseUrl: 'postgres://synthetic', managerUrl: 'http://manager.invalid' } }));
vi.mock('./db.js', () => ({
  pool: {
    query: async(sql: string, params: unknown[] = []) => {
      if (sql.includes('SET owner_id=$2, lease_token=$3')) return { rowCount: 1, rows: [{ playbook_state: harness.playbook }] };
      if (sql.includes('SET status=$2, playbook_state=$3::jsonb')) {
        harness.settled.push({ status: params[1] as string, error: params[3] as string | null, playbook: JSON.parse(params[2] as string) });
      }
      return { rowCount: 1, rows: [] };
    },
  },
  closeDb: async() => { harness.done?.() },
}));
vi.mock('./events.js', () => ({
  emitEvent:   async(_executionId: string, _workflowId: string, type: string, payload: unknown, nodeId?: string) => { harness.events.push({ type, payload, nodeId }) },
  closeEvents: async() => undefined,
}));
vi.mock('./toolClient.js', () => ({
  WorkflowToolClient: class {
    call(tool: string, input: Record<string, unknown>) {
      harness.toolCalls.push({ tool, input });
      return harness.toolCall(tool, input);
    }
  },
  DesktopAgentLauncher: class {
    run(agentId: string, prompt: string, label: string) {
      harness.agentRuns.push({ agentId, prompt, label });
      return harness.agentRun(agentId, prompt, label);
    }
  },
}));
vi.mock('./runtime.js', () => ({
  OnDemandRuntimeLauncher: class {
    run(ref: string, inputs: Record<string, unknown>) {
      harness.functionRuns.push({ ref, inputs });
      return harness.functionRun(ref, inputs);
    }
  },
}));
vi.mock('./childRunWaiter.js', () => ({ ChildRunWaiter: class { waitForChild() { return Promise.resolve({}) } } }));
vi.mock('./WorkflowAdmissionNotifier.js', () => ({ WorkflowAdmissionNotifier: class { notifyStatusChange() { return Promise.resolve() } } }));

const SUBTYPE_CATEGORY: Record<string, string> = { manual: 'trigger', response: 'io', router: 'routing' };

/** trigger → nodes[0] → nodes[1] → … ; each node is [id, subtype, label, config]. */
function chain(...nodes: Array<[string, string, string, Record<string, unknown>?]>): WorkflowPlaybookState {
  const all: Array<[string, string, string, Record<string, unknown>?]> = [['trigger', 'manual', 'Start', {}], ...nodes];
  return {
    workflowId: 'wf', executionId: 'execution-1',
    definition: {
      id: 'wf', name: 'Fixture', description: '', version: 1,
      createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
      nodes: all.map(([id, subtype, label, config]) => ({
        id, type: 'workflow', position: { x: 0, y: 0 }, data: { subtype, category: SUBTYPE_CATEGORY[subtype] ?? 'agent', label, config: config ?? {} },
      })),
      edges: all.slice(1).map(([id], index) => ({ id: `e${ index }`, source: all[index][0], target: id })),
    },
    currentNodeIds:   ['trigger'],
    completedNodeIds: [],
    nodeOutputs:      {},
    status:           'running',
    startedAt:        '2026-12-28T00:00:00.000Z',
  } as unknown as WorkflowPlaybookState;
}

/** Imports runner.ts (which runs the execution) and resolves once it has closed its db. */
async function runWorkflow(playbook: WorkflowPlaybookState, prepare?: (outcomes: typeof import('./AgentJobOutcomeExtractor.js')) => void): Promise<Settled> {
  harness.playbook = playbook;
  const finished = new Promise<void>(resolve => { harness.done = resolve });
  vi.resetModules();
  // Error classes must come from the same fresh module graph runner.ts imports, or instanceof fails.
  prepare?.(await import('./AgentJobOutcomeExtractor.js'));
  await import('./runner.js');
  await finished;
  expect(harness.settled).toHaveLength(1);
  return harness.settled[0] as Settled;
}

const eventTypes = () => harness.events.map(event => event.type);
const QUOTA_BANNER = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 76h50m34s.';

beforeEach(() => {
  vi.stubEnv('SULLA_EXECUTION_ID', 'execution-1');
  vi.stubEnv('SULLA_RUN_TOKEN', 'synthetic-run-token');
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  harness.events.length = 0;
  harness.settled.length = 0;
  harness.toolCalls.length = 0;
  harness.agentRuns.length = 0;
  harness.functionRuns.length = 0;
  harness.toolCall = async() => ({ ok: true });
  harness.agentRun = async() => ({ output: 'agent output' });
  harness.functionRun = async() => ({ ok: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('WorkflowRunner · tool-call failures (S3b #4688)', () => {
  // risk: routine reliability — a failed exec fails the run with its label and real error.
  it('fails the run when a tool call fails and continueOnError is off', async() => {
    harness.toolCall = async() => { throw new Error('meta/exec failed: Command failed with exit code 2') };

    const settled = await runWorkflow(chain(['exec', 'tool-call', 'Run command', { toolName: 'exec' }], ['after', 'tool-call', 'After', { toolName: 'exec' }]));

    expect(settled.status).toBe('failed');
    expect(settled.error).toContain('Node "Run command" failed:');
    expect(settled.error).toContain('exit code 2');
    expect(harness.events.find(event => event.type === 'node_failed')).toMatchObject({ nodeId: 'exec', payload: { nodeLabel: 'Run command' } });
    expect(eventTypes()).not.toContain('workflow_completed');
    expect(harness.toolCalls).toHaveLength(1);
  });

  // risk: routine reliability — continueOnError completes the node with failed:true and runs the next node.
  it('continues past a failed tool call when continueOnError is on', async() => {
    harness.toolCall = async(_tool, input) => {
      if (input.step === 'first') throw new Error('meta/exec failed: boom');
      return { ok: true };
    };

    const settled = await runWorkflow(chain(
      ['exec', 'tool-call', 'Run command', { toolName: 'exec', defaults: { step: 'first' }, continueOnError: true }],
      ['after', 'tool-call', 'After', { toolName: 'exec', defaults: { step: 'second' } }],
    ));

    expect(settled.status).toBe('completed');
    expect(harness.toolCalls).toHaveLength(2);
    const failedNode = harness.events.find(event => event.type === 'node_completed' && event.nodeId === 'exec');
    expect(failedNode?.payload).toMatchObject({ failed: true });
    expect(settled.playbook.nodeOutputs.exec).toMatchObject({ failed: true });
    expect(String(settled.playbook.nodeOutputs.exec.result)).toContain('Failed:');
    expect(eventTypes()).toContain('workflow_completed');
  });
});

describe('WorkflowRunner · functions (S3b #4688)', () => {
  // risk: routine reliability — a function returning success:false fails the run.
  it('fails the run on a function result the classifier flags', async() => {
    harness.functionRun = async() => ({ success: false, error: 'x' });

    const settled = await runWorkflow(chain(['fn', 'function', 'Budget', { functionRef: 'function://budget', inputs: {} }]));

    expect(settled.status).toBe('failed');
    expect(settled.error).toContain('Node "Budget" failed');
  });

  it('continues past a flagged function result with continueOnError', async() => {
    harness.functionRun = async() => ({ success: false, error: 'x' });

    const settled = await runWorkflow(chain(['fn', 'function', 'Budget', { functionRef: 'function://budget', inputs: {}, continueOnError: true }]));

    expect(settled.status).toBe('completed');
    expect(settled.playbook.nodeOutputs.fn).toMatchObject({ failed: true });
  });

  // risk: data accuracy — typed inputs keep their JSON type (prod:true never becomes 'true').
  it('passes typed function inputs through as booleans', async() => {
    await runWorkflow(chain(['fn', 'function', 'Deploy', { functionRef: 'function://deploy', inputs: { prod: true, n: 2 } }]));

    expect(harness.functionRuns).toHaveLength(1);
    expect(harness.functionRuns[0].inputs.prod).toBe(true);
    expect(harness.functionRuns[0].inputs.n).toBe(2);
  });
});

describe('WorkflowRunner · response nodes (S3b #4688)', () => {
  // risk: false positive — a deterministic render that quotes a quota banner stays green and spawns no agent.
  it('completes a rendered response without an agent or quota screening', async() => {
    harness.toolCall = async() => QUOTA_BANNER;

    const settled = await runWorkflow(chain(
      ['health', 'tool-call', 'Health', { toolName: 'exec' }],
      ['resp', 'response', 'Reply', { responseTemplate: 'Report: {{health.result}}' }],
    ));

    expect(settled.status).toBe('completed');
    expect(harness.agentRuns).toEqual([]);
    const completed = harness.events.find(event => event.type === 'node_completed' && event.nodeId === 'resp');
    expect(completed?.payload.output).toBe(`Report: ${ QUOTA_BANNER }`);
  });

  // risk: data accuracy — a pre-upgrade checkpoint (no renderedResponse) re-renders, never ''.
  it('re-renders a pre-upgrade response checkpoint', async() => {
    const playbook = chain(
      ['health', 'tool-call', 'Health', { toolName: 'exec' }],
      ['resp', 'response', 'Reply', { responseTemplate: 'Report: {{health.result}}' }],
    );
    playbook.currentNodeIds = ['resp'];
    playbook.completedNodeIds = ['trigger', 'health'];
    playbook.nodeOutputs = {
      trigger: { nodeId: 'trigger', label: 'Start', subtype: 'manual', result: '', completedAt: '2026-12-28T00:00:00.000Z' },
      health:  { nodeId: 'health', label: 'Health', subtype: 'tool-call', result: 'all green', completedAt: '2026-12-28T00:00:00.000Z' },
    } as any;
    playbook.pendingDecision = { nodeId: 'resp', subtype: 'response', prompt: 'legacy prompt' } as any;

    const settled = await runWorkflow(playbook);

    expect(settled.status).toBe('completed');
    expect(harness.agentRuns).toEqual([]);
    const completed = harness.events.find(event => event.type === 'node_completed' && event.nodeId === 'resp');
    expect(completed?.payload.output).toBe('Report: all green');
  });
});

describe('WorkflowRunner · agent answers (S3b #4688)', () => {
  // risk: routine reliability — workflow_failed from resolveDecision (quota banner as a router answer) fails the run.
  it('fails the run when a decision answer is a quota banner', async() => {
    harness.agentRun = async() => ({ output: QUOTA_BANNER });
    const playbook = chain(
      ['route', 'router', 'Route', { routes: [{ label: 'Yes', description: 'go' }, { label: 'No', description: 'stop' }] }],
    );

    const settled = await runWorkflow(playbook);

    expect(settled.status).toBe('failed');
    expect(settled.error).toMatch(/quota|76h50m34s/i);
    expect(eventTypes()).toContain('node_failed');
    expect(eventTypes()).not.toContain('workflow_completed');
  });

  // risk: availability — a quota-parked agent fails the step with the launcher's own message.
  it('fails the run with the AgentStepQuotaExhausted message', async() => {
    const message = 'Agent Health is parked: provider quota exhausted (anthropic), resets in 3h 12m. Failing the step instead of waiting.';
    const settled = await runWorkflow(
      chain(['health', 'agent', 'Health', { agentId: 'researcher', prompt: 'check' }], ['after', 'tool-call', 'After', { toolName: 'exec' }]),
      ({ AgentStepQuotaExhausted }) => {
        harness.agentRun = async() => { throw new AgentStepQuotaExhausted(message, 'Health', 'j1', undefined, 'anthropic') };
      },
    );

    expect(settled.status).toBe('failed');
    expect(settled.error).toBe(message);
    expect(harness.toolCalls).toEqual([]);
  });

  // risk: routine reliability — an agent node whose answer is a provider banner fails instead of storing green output.
  it('fails the run when an agent node answers with a quota banner', async() => {
    harness.agentRun = async() => ({ output: QUOTA_BANNER });

    const settled = await runWorkflow(chain(['health', 'agent', 'Health', { agentId: 'researcher', prompt: 'check' }]));

    expect(settled.status).toBe('failed');
    expect(settled.playbook.completedNodeIds).not.toContain('health');
  });

  // risk: false positive — an agent answer that merely discusses rate limits stays green.
  it('completes an agent answer that discusses rate limits', async() => {
    harness.agentRun = async() => ({ output: 'Rate limit exceeded on /v1/orders for 3 tenants since 02:00 UTC. Top offender is tenant 42; recommend raising the bucket.' });

    const settled = await runWorkflow(chain(['health', 'agent', 'Health', { agentId: 'researcher', prompt: 'check' }]));

    expect(settled.status).toBe('completed');
  });
});
