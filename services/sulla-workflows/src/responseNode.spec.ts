// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { processNextStep, resolveDecision } from '../../../packages/workflow-engine/src/WorkflowPlaybook.js';
import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

import { deterministicResponse } from './responseNode.js';

function playbook(config: Record<string, unknown>): WorkflowPlaybookState {
  return {
    workflowId:  'routine',
    executionId: 'execution',
    definition:  {
      id: 'routine', name: 'Routine', description: '', version: 1,
      createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z',
      nodes: [
        { id: 'collect', type: 'workflow', position: { x: 0, y: 0 }, data: { subtype: 'tool-call', category: 'agent', label: 'Collect Prizes', config: {} } },
        { id: 'reply', type: 'workflow', position: { x: 1, y: 0 }, data: { subtype: 'response', category: 'io', label: 'Report', config } },
      ],
      edges: [{ id: 'e1', source: 'collect', target: 'reply' }],
    },
    currentNodeIds:   ['reply'],
    completedNodeIds: ['collect'],
    nodeOutputs:      {
      collect: { nodeId: 'collect', label: 'Collect Prizes', subtype: 'tool-call', category: 'agent', result: '3 new prizes', completedAt: '2026-12-23T00:00:00.000Z' },
    },
    status:    'running',
    startedAt: '2026-12-23T00:00:00.000Z',
  } as WorkflowPlaybookState;
}

describe('standalone response nodes render without an Agent', () => {
  // risk: cost + safety — every scheduled run used to launch an unattended Opus Agent job for a card nobody sees.
  it('resolves {{...}} references and completes the node from the rendered text', () => {
    const step = processNextStep(playbook({ responseTemplate: 'Collected: {{Collect Prizes}}' }));
    expect(step.action).toBe('prompt_agent');
    if (step.action !== 'prompt_agent') throw new Error('expected prompt_agent');
    expect(step.prompt).not.toContain('{{');
    const rendered = deterministicResponse(step.updatedPlaybook.pendingDecision);
    expect(rendered).toBe('Collected: 3 new prizes');

    const resolved = resolveDecision(step.updatedPlaybook, rendered!);
    expect(resolved.updatedPlaybook.pendingDecision).toBeUndefined();
    expect(resolved.updatedPlaybook.nodeOutputs.reply?.result).toBe('Collected: 3 new prizes');
  });

  it('passes upstream output through when no template is set', () => {
    const step = processNextStep(playbook({}));
    if (step.action !== 'prompt_agent') throw new Error('expected prompt_agent');
    expect(deterministicResponse(step.updatedPlaybook.pendingDecision)).toBe('3 new prizes');
  });

  it('keeps the Agent path when the author opts in with respondWithAgent', () => {
    const step = processNextStep(playbook({ responseTemplate: 'Summarize {{Collect Prizes}}', respondWithAgent: true }));
    if (step.action !== 'prompt_agent') throw new Error('expected prompt_agent');
    expect(deterministicResponse(step.updatedPlaybook.pendingDecision)).toBeUndefined();
  });

  it('never short-circuits router or condition decisions', () => {
    expect(deterministicResponse({ nodeId: 'route', subtype: 'router', prompt: 'pick' })).toBeUndefined();
    expect(deterministicResponse(undefined)).toBeUndefined();
  });
});
