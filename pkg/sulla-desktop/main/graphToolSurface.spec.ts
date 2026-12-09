// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { AgentAwarenessPolicy } from '@pkg/agent/services/AgentAwarenessPolicy';
import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import type { ToolExecutionContext } from '@pkg/agent/tools/executionContext';
import { buildGraphToolHandler, resolveGraphToolSurface } from './graphToolSurface';

function graphState(threadId: string, allowedToolNames: string[]): BaseThreadState {
  return {
    messages: [],
    metadata: {
      action: 'use_tools', threadId, wsChannel: 'child-channel', llmModel: 'test-model', llmLocal: false,
      cycleComplete: false, waitingForUser: false, isSubAgent: true, subAgentDepth: 0, options: {},
      currentNodeId: 'tools', consecutiveSameNode: 0, iterations: 0, revisionCount: 0,
      maxIterationsReached: false, memory: { knowledgeBaseContext: '', chatSummariesContext: '' },
      subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
      finalSummary: '', finalState: 'running', returnTo: null, allowedToolNames,
    },
  };
}

describe('graph-bound question tool surface', () => {
  it('dispatches the persistent question action with the delegated child graph state when exec grants the catalog', async() => {
    // risk: identity integrity — a CLI/MCP catalog call must keep the child thread that DecisionRouteResolver uses to find its parent.
    const state = graphState('child-thread', ['exec']);
    const allowed = resolveGraphToolSurface(state.metadata, new AgentAwarenessPolicy())!;
    const invoke = vi.fn(async(_args: Record<string, unknown>, invocationState: BaseThreadState) => ({ success: true, result: invocationState.metadata.threadId }));
    const getTool = vi.fn(async() => ({
      name: 'ask_user_question', metadata: { category: 'meta' },
      invoke,
      call: vi.fn(async() => ({ success: true, result: '' })),
    }));
    const handler = buildGraphToolHandler(allowed, getTool,
      { state, resolveClerkCaller: async() => ({}), executionTarget: () => undefined }, new AgentAwarenessPolicy());

    const result = await handler({ tool: 'ask_user_question', args: { questions: [] } }, { signal: new AbortController().signal });

    expect(result).toMatchObject({ content: [{ text: 'child-thread' }] });
    expect(invoke).toHaveBeenCalledWith({ questions: [] }, state);
  });

  it('refuses the question action when a delegated agent has only a narrow non-exec allowlist', async() => {
    // risk: permissions — making parent decisions reachable must not grant a narrow worker the full question capability.
    const state = graphState('restricted-child', ['files/search']);
    const allowed = resolveGraphToolSurface(state.metadata, new AgentAwarenessPolicy())!;
    const getTool = vi.fn(async() => ({ call: async(_args: Record<string, unknown>) => ({ success: false }) }));
    const handler = buildGraphToolHandler(allowed, getTool,
      { state, resolveClerkCaller: async() => ({}), executionTarget: () => undefined }, new AgentAwarenessPolicy());

    const result = await handler({ tool: 'ask_user_question', args: { questions: [] } }, { signal: new AbortController().signal });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not in this agent\'s configured tool surface');
    expect(getTool).not.toHaveBeenCalled();
  });

  it('allows catalog tools from a container session when exec is listed', async() => {
    // risk: permissions — an exec-enabled container must retain access to the full catalog.
    const state = graphState('container-child', ['exec', 'files/search']);
    const allowed = resolveGraphToolSurface(state.metadata, new AgentAwarenessPolicy())!;
    const executionContext: ToolExecutionContext = {
      v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'synthetic-user', org_id: 'synthetic-org',
      agent_id: 'synthetic-agent', pod_id: 'synthetic-pod', thread_id: 'container-child', job_id: 'synthetic-job',
      device_id: 'synthetic-device', scopes: ['*'], iat: 1, exp: 9999999999,
      jti: 'synthetic-jti', request_id: 'synthetic-request',
    };
    const call = vi.fn(async() => ({ success: true, result: 'docker is available' }));
    const getTool = vi.fn(async() => ({ name: 'docker/ps', metadata: { category: 'docker' }, call }));
    const handler = buildGraphToolHandler(allowed, getTool,
      { state, executionContext, resolveClerkCaller: async() => ({}), executionTarget: () => undefined }, new AgentAwarenessPolicy());

    const result = await handler({ tool: 'docker/ps' }, { signal: new AbortController().signal });

    expect(result).toMatchObject({ content: [{ text: 'docker is available' }] });
    expect(getTool).toHaveBeenCalledWith('docker/ps');
    expect(call).toHaveBeenCalledOnce();
  });
});
