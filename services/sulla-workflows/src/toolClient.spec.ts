// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { completeSubAgent, failWorkflow, processNextStep } from '../../../packages/workflow-engine/src/WorkflowPlaybook.js';
import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

import { WorkflowToolCallFailure, WorkflowToolClient } from './toolClient.js';

function response(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async() => payload,
  } as Response;
}

function clientWith(payload: unknown, status = 200): WorkflowToolClient {
  const request = vi.fn(async() => response(payload, status));
  return new WorkflowToolClient('synthetic-run-token', 'http://manager.invalid', request as unknown as typeof fetch);
}

function playbook(subtype: 'tool-call' | 'desktop-notification' = 'tool-call'): WorkflowPlaybookState {
  return {
    workflowId:       'routine',
    executionId:      'execution',
    definition: {
      id: 'routine', name: 'Routine', description: '', version: 1,
      createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z',
      nodes: [{
        id: 'exec', type: 'workflow', position: { x: 0, y: 0 },
        data: { subtype, category: subtype === 'tool-call' ? 'agent' : 'io', label: 'Run command', config: { toolName: 'exec', defaults: {} } },
      }],
      edges: [],
    },
    currentNodeIds:   ['exec'],
    completedNodeIds: [],
    nodeOutputs:      {},
    status:           'running',
    startedAt:        '2026-12-23T00:00:00.000Z',
  };
}

describe('WorkflowToolClient tool-call failure handling', () => {
  // risk: routine reliability — an exec failure must not be checkpointed as a successful node.
  it('routes a non-zero exec result into the engine workflow_failed action with a safe, bounded error', async() => {
    const current = playbook();
    const step = processNextStep(current);
    expect(step.action).toBe('execute_tool_call');
    if (step.action !== 'execute_tool_call') throw new Error('expected a tool-call step');

    const failureText = `Command failed with exit code 1: Bearer synthetic-token api_key=synthetic-key ${ 'x'.repeat(510) }`;
    const client = clientWith({ success: true, result: { successBoolean: false, responseString: failureText } });
    let failure: unknown;
    try {
      await client.call(step.toolName, step.params);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(WorkflowToolCallFailure);
    expect((failure as Error).message.startsWith('exec failed: Command failed with exit code 1:')).toBe(true);
    expect((failure as Error).message).not.toContain('synthetic-token');
    expect((failure as Error).message).not.toContain('synthetic-key');
    expect((failure as Error).message.slice('exec failed: '.length).length).toBe(500);

    const failed = failWorkflow(current, (failure as Error).message);
    expect(failed.action).toBe('workflow_failed');
    expect(failed.updatedPlaybook.status).toBe('failed');
    expect(failed.error).toContain('exec failed: Command failed with exit code 1:');
    expect(failed.updatedPlaybook.completedNodeIds).toEqual([]);
  });

  // risk: routine reliability — successful output that mentions a past failure is still success.
  it('completes successful calls whose output merely contains the word failed', async() => {
    const current = playbook();
    const client = clientWith({ success: true, result: { successBoolean: true, responseString: 'The earlier check failed; this run succeeded.' } });

    const result = await client.call('exec', {});
    const completed = completeSubAgent(current, 'exec', result);

    expect(result).toEqual({ successBoolean: true, responseString: 'The earlier check failed; this run succeeded.' });
    expect(completed.updatedPlaybook.status).toBe('completed');
    expect(completed.updatedPlaybook.completedNodeIds).toEqual(['exec']);
  });

  // risk: routine reliability — the desktop-notification preset still dispatches its native notify_user tool.
  it('keeps the notify_user preset on the successful native tool-call path', async() => {
    const current = playbook('desktop-notification');
    const step = processNextStep(current);
    expect(step.action).toBe('execute_tool_call');
    if (step.action !== 'execute_tool_call') throw new Error('expected a notification tool-call step');
    expect(step.toolName).toBe('notify_user');

    const client = clientWith({ success: true, result: { successBoolean: true, responseString: 'Notification sent.' } });
    const result = await client.call(step.toolName, step.params);
    const completed = completeSubAgent(current, step.nodeId, result);

    expect(completed.updatedPlaybook.status).toBe('completed');
  });

  // risk: routine reliability — nested failure envelopes must retain the structured failure bit.
  it('does not unwrap a failed result object that also carries a result field', async() => {
    const client = clientWith({ success: true, result: { success: false, error: { message: 'Tool rejected the request.' }, result: 'discarded payload' } });

    await expect(client.call('exec', {})).rejects.toMatchObject({
      name:    'WorkflowToolCallFailure',
      message: 'exec failed: Tool rejected the request.',
    });
  });

  // risk: routine reliability — transport failures stay distinct from a tool's structured result.
  it('keeps the existing HTTP error behavior unchanged', async() => {
    const client = clientWith({ error: { message: 'Tool API unavailable' } }, 503);

    await expect(client.call('exec', {})).rejects.toMatchObject({
      name:    'Error',
      message: 'Tool API unavailable',
    });
    await expect(client.call('exec', {})).rejects.not.toBeInstanceOf(WorkflowToolCallFailure);
  });
});
