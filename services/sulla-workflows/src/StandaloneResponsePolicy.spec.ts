// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

import { StandaloneResponsePolicy } from './StandaloneResponsePolicy.js';

function playbook(
  pendingDecision: Record<string, unknown> | undefined,
  responseConfig: Record<string, unknown> = { responseTemplate: 'Report: {{health.result}}' },
  includeResponseNode = true,
): WorkflowPlaybookState {
  const nodes: any[] = [
    { id: 'health', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'agent', category: 'agent', label: 'Health', config: {} } },
  ];
  if (includeResponseNode) {
    nodes.push({ id: 'resp', type: 'workflow', position: { x: 1, y: 0 }, data: { subtype: 'response', category: 'io', label: 'Reply', config: responseConfig } });
  }
  return {
    workflowId: 'routine', executionId: 'execution',
    definition: {
      id: 'routine', name: 'Routine', description: '', version: 1,
      createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
      nodes, edges: [{ id: 'e1', source: 'health', target: 'resp' }],
    },
    currentNodeIds:   ['resp'],
    completedNodeIds: ['health'],
    nodeOutputs:      { health: { nodeId: 'health', label: 'Health', subtype: 'agent', category: 'agent', result: 'all green', completedAt: '2026-12-28T00:00:00.000Z' } },
    status:           'running',
    startedAt:        '2026-12-28T00:00:00.000Z',
    pendingDecision:  pendingDecision as any,
  } as WorkflowPlaybookState;
}

describe('StandaloneResponsePolicy (S3b #4688)', () => {
  const policy = new StandaloneResponsePolicy();

  // risk: routine reliability — a rendered response completes without spawning an agent.
  it('completes a rendered response deterministically', () => {
    expect(policy.decide(playbook({ nodeId: 'resp', subtype: 'response', renderedResponse: 'Hi Bob', respondWithAgent: false })))
      .toEqual({ mode: 'deterministic', nodeId: 'resp', text: 'Hi Bob', reRendered: false });
  });

  it('hands respondWithAgent:true to an agent', () => {
    expect(policy.decide(playbook({ nodeId: 'resp', subtype: 'response', renderedResponse: 'Hi', respondWithAgent: true })))
      .toEqual({ mode: 'agent', nodeId: 'resp' });
  });

  // risk: data accuracy — a pre-upgrade checkpoint is re-rendered, never answered with ''.
  it('re-renders a pre-upgrade checkpoint that has no renderedResponse', () => {
    const decision = policy.decide(playbook({ nodeId: 'resp', subtype: 'response' }));

    expect(decision).toEqual({ mode: 'deterministic', nodeId: 'resp', text: 'Report: all green', reRendered: true });
  });

  it('reads respondWithAgent from the node config for a pre-upgrade checkpoint', () => {
    expect(policy.decide(playbook({ nodeId: 'resp', subtype: 'response' }, { responseTemplate: 'x', respondWithAgent: true })))
      .toEqual({ mode: 'agent', nodeId: 'resp' });
  });

  it('throws when the pending response node is missing from the definition', () => {
    expect(() => policy.decide(playbook({ nodeId: 'resp', subtype: 'response' }, {}, false))).toThrow(/cannot be rendered/);
  });

  it('ignores a non-response decision', () => {
    expect(policy.decide(playbook({ nodeId: 'resp', subtype: 'router' }))).toEqual({ mode: 'not_response' });
  });
});
