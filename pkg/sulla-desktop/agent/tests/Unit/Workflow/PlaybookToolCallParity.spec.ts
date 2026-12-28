// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: in-process (Desktop) workflows resolve tool names canonically and fail honestly, like the service runner
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W2/W4, plan must-fix 4 · PR #4688 (S3b)
// Catches: notify/notify_user or browser/browser_wait not found by the in-process registry, a failed tool call
//          re-entering the graph as "the workflow will continue", and continueOnError ignored.

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

const registry = vi.hoisted(() => ({
  categoryTools: new Set<string>(),
  registered:    new Set<string>(),
  categoryCalls: [] as Array<[string, string]>,
  exactCalls:    [] as string[],
}));
vi.mock('../../../tools/registry', () => ({
  toolRegistry: {
    createToolForCategory: async(category: string, name: string) => {
      registry.categoryCalls.push([category, name]);
      if (registry.categoryTools.has(`${ category }/${ name }`)) return { name: `${ category }/${ name }` };
      throw new Error(`no ${ category }/${ name }`);
    },
    isRegistered: (name: string) => registry.registered.has(name),
    createTool:   async(name: string) => {
      registry.exactCalls.push(name);
      return { name: `exact:${ name }` };
    },
  },
}));

import { PlaybookController } from '../../../controllers/PlaybookController';

function definition(continueOnError?: boolean) {
  return {
    id: 'wf', name: 'Fixture', description: '', version: 1, createdAt: 'now', updatedAt: 'now',
    nodes: [
      { id: 'trigger', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'manual', category: 'trigger', label: 'Start', config: {} } },
      { id: 'exec', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'tool-call', category: 'agent', label: 'Run command', config: { toolName: 'exec', ...(continueOnError === undefined ? {} : { continueOnError }) } } },
      { id: 'after', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'tool-call', category: 'agent', label: 'After', config: { toolName: 'exec' } } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'exec' }, { id: 'e2', source: 'exec', target: 'after' }],
  };
}

function workflowState(continueOnError?: boolean) {
  return {
    messages: [] as any[],
    metadata: {
      threadId: 'wf-thread', wsChannel: 'sulla-desktop',
      activeWorkflow: {
        workflowId: 'wf', executionId: 'execution-1', status: 'running', definition: definition(continueOnError),
        currentNodeIds: ['exec'], completedNodeIds: ['trigger'],
        nodeOutputs: { trigger: { nodeId: 'trigger', label: 'Start', subtype: 'manual', result: '', completedAt: 'now' } },
        startedAt: 'now',
      },
    } as any,
  };
}

function controller() {
  const graph = { execute: vi.fn(async(state: any) => state), getEntryPoint: () => 'input_handler' };
  const instance = new PlaybookController<any>(graph as any) as any;
  const released: Array<{ outcome: string; error?: string; playbook: any }> = [];
  const events: Array<{ type: string; data: any }> = [];
  vi.spyOn(instance, 'releaseWorkflow').mockImplementation(async(state: any, playbook: any, outcome: any, error?: any) => {
    released.push({ outcome, error, playbook });
    return state;
  });
  vi.spyOn(instance, 'emitPlaybookEvent').mockImplementation((_state: any, type: any, data: any = {}) => { events.push({ type, data }) });
  vi.spyOn(instance, 'saveCheckpoint').mockImplementation(async() => undefined);
  vi.spyOn(instance, 'settlePlaybookExecution').mockImplementation(async() => undefined);
  vi.spyOn(instance, 'emitEdgeActivations').mockImplementation(() => undefined);
  vi.spyOn(instance, 'injectWorkflowMessage').mockImplementation(() => undefined);
  return { instance, graph, released, events };
}

beforeEach(() => {
  registry.categoryTools.clear();
  registry.registered.clear();
  registry.categoryCalls.length = 0;
  registry.exactCalls.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('PlaybookController · canonical tool resolution (S3b #4688)', () => {
  // risk: routine reliability — the desktop-notification preset (notify/notify_user) and its legacy bare name both reach notify_user.
  it.each(['notify/notify_user', 'notify_user'])('resolves %s to notify/notify_user in the registry', async(toolName) => {
    registry.categoryTools.add('notify/notify_user');

    const tool = await controller().instance.createWorkflowTool(toolName);

    expect(tool).toEqual({ name: 'notify/notify_user' });
    expect(registry.categoryCalls[0]).toEqual(['notify', 'notify_user']);
  });

  // risk: routine reliability — a registry-key qualified name resolves inside its category.
  it('resolves browser/browser_wait through the browser category', async() => {
    registry.categoryTools.add('browser/browser_wait');

    const tool = await controller().instance.createWorkflowTool('browser/browser_wait');

    expect(tool).toEqual({ name: 'browser/browser_wait' });
    expect(registry.categoryCalls[0]).toEqual(['browser', 'browser_wait']);
  });

  // risk: routine reliability — a runtime-registered tool the catalog does not know is still found by exact key.
  it('falls back to the exact registry key for a runtime-registered tool', async() => {
    registry.registered.add('custom_runtime_tool');

    await expect(controller().instance.createWorkflowTool('custom_runtime_tool')).resolves.toEqual({ name: 'exact:custom_runtime_tool' });
    expect(registry.exactCalls).toEqual(['custom_runtime_tool']);
  });

  // risk: routine reliability — an unknown, unregistered name fails with the resolver's message.
  it('rejects an unknown, unregistered tool', async() => {
    await expect(controller().instance.createWorkflowTool('definitely_not_a_tool')).rejects.toThrow(/definitely_not_a_tool/);
    expect(registry.exactCalls).toEqual([]);
  });
});

describe('PlaybookController · tool-call failures (S3b #4688)', () => {
  // risk: routine reliability — a failed tool call fails the workflow and never re-enters the graph.
  it('fails the workflow when continueOnError is off', async() => {
    const { instance, graph, released, events } = controller();
    const state = workflowState();

    await instance.applyToolOrFunctionFailure(state, 'exec', 'Run command', 'tool-call', { success: false, result: 'Command failed with exit code 2' });

    expect(released).toHaveLength(1);
    expect(released[0].outcome).toBe('failed');
    expect(released[0].error).toBe('Node "Run command" failed: Command failed with exit code 2');
    expect(events.map(event => event.type)).toEqual(expect.arrayContaining(['node_failed', 'workflow_failed']));
    expect(graph.execute).not.toHaveBeenCalled();
  });

  // risk: routine reliability — continueOnError completes the node with failed:true and keeps walking.
  it('completes the node with failed:true when continueOnError is on', async() => {
    const { instance, graph, released, events } = controller();
    const state = workflowState(true);

    const result = await instance.applyToolOrFunctionFailure(state, 'exec', 'Run command', 'tool-call', new Error('boom'));

    expect(result).toBeUndefined();
    expect(released).toEqual([]);
    expect(state.metadata.activeWorkflow.nodeOutputs.exec).toMatchObject({ failed: true, result: 'Failed: boom' });
    expect(state.metadata.activeWorkflow.currentNodeIds).toContain('after');
    expect(events.find(event => event.type === 'node_completed')?.data).toMatchObject({ nodeId: 'exec', failed: true });
    expect(events.map(event => event.type)).not.toContain('workflow_failed');
    expect(graph.execute).not.toHaveBeenCalled();
  });
});

describe('PlaybookController · nested failure unwinds every level (S5 #4694)', () => {
  // risk: stuck settlement — a failure two workflows deep must settle the child, the middle and the root as failed;
  // popping one level would strand the grandparent running forever.
  it('settles a 2-deep nested failure failed at every level and releases the root', async() => {
    const { instance, graph, released, events } = controller();
    const state = workflowState();
    const parentPlaybook = (executionId: string) => ({ ...workflowState().metadata.activeWorkflow, executionId, currentNodeIds: ['exec'] });
    state.metadata.activeWorkflow.executionId = 'child';
    state.metadata.workflowStack = [
      { nodeId: 'root-subworkflow-node', playbook: parentPlaybook('root') },
      { nodeId: 'middle-subworkflow-node', playbook: parentPlaybook('middle') },
    ];

    await instance.applyToolOrFunctionFailure(state, 'exec', 'Run command', 'tool-call', { success: false, result: 'Command failed with exit code 2' });

    const settled = (instance.settlePlaybookExecution as any).mock.calls.map(([playbook, outcome]: any[]) => [playbook.executionId, outcome]);
    expect(settled).toEqual([['child', 'failed'], ['middle', 'failed']]);
    expect(state.metadata.workflowStack).toEqual([]);
    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ outcome: 'failed', playbook: { executionId: 'root', status: 'failed' } });
    expect(events.filter(event => event.type === 'node_failed').map(event => event.data.nodeId))
      .toEqual(expect.arrayContaining(['middle-subworkflow-node', 'root-subworkflow-node']));
    expect(events.filter(event => event.type === 'workflow_failed').length).toBeGreaterThanOrEqual(3);
    expect(graph.execute).not.toHaveBeenCalled();
  });
});
