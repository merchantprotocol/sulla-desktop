// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { completeSubAgent, failWorkflow, processNextStep } from '../../../packages/workflow-engine/src/WorkflowPlaybook.js';
import type { WorkflowPlaybookState } from '../../../packages/workflow-engine/src/types.js';

import { WorkflowToolCallFailure, WorkflowToolClient } from './toolClient.js';
import { WorkflowToolTargetError } from './WorkflowToolTargetResolver.js';

function response(payload: unknown, status = 200): Response {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async() => JSON.parse(text),
    text: async() => text,
  } as Response;
}

function requestWith(payload: unknown, status = 200) {
  return vi.fn(async(_url: string, _init?: RequestInit) => response(payload, status));
}

function clientWith(payload: unknown, status = 200): WorkflowToolClient {
  return new WorkflowToolClient('synthetic-run-token', 'http://manager.invalid', requestWith(payload, status) as unknown as typeof fetch);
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
    expect((failure as Error).message.startsWith('meta/exec failed: Command failed with exit code 1:')).toBe(true);
    expect((failure as Error).message).not.toContain('synthetic-token');
    expect((failure as Error).message).not.toContain('synthetic-key');
    expect((failure as Error).message.slice('meta/exec failed: '.length).length).toBe(500);

    const failed = failWorkflow(current, (failure as Error).message);
    expect(failed.action).toBe('workflow_failed');
    expect(failed.updatedPlaybook.status).toBe('failed');
    expect(failed.error).toContain('meta/exec failed: Command failed with exit code 1:');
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

  // risk: routine reliability / permissions — the desktop-notification preset dispatches notify/notify_user
  // (S1 #4682), so the run capability is minted for notify/*, not meta/*.
  it('keeps the notify_user preset on the successful native tool-call path', async() => {
    const current = playbook('desktop-notification');
    const step = processNextStep(current);
    expect(step.action).toBe('execute_tool_call');
    if (step.action !== 'execute_tool_call') throw new Error('expected a notification tool-call step');
    expect(step.toolName).toBe('notify/notify_user');

    const client = clientWith({ success: true, result: { successBoolean: true, responseString: 'Notification sent.' } });
    const result = await client.call(step.toolName, step.params);
    const completed = completeSubAgent(current, step.nodeId, result);

    expect(completed.updatedPlaybook.status).toBe('completed');
  });

  // risk: routine reliability — nested failure envelopes must retain the structured failure bit.
  // S1's classifier reads the message from `result` before `error` (PR #4682), so the nested result text is the message.
  it('does not unwrap a failed result object that also carries a result field', async() => {
    const client = clientWith({ success: true, result: { success: false, error: { message: 'Tool rejected the request.' }, result: 'discarded payload' } });

    await expect(client.call('exec', {})).rejects.toMatchObject({
      name:    'WorkflowToolCallFailure',
      message: 'meta/exec failed: discarded payload',
    });
  });

  // risk: routine reliability — an HTTP failure is a tool-call failure with the real error text (S3b #4688).
  it('fails HTTP 503 as a WorkflowToolCallFailure scoped to the canonical tool', async() => {
    const client = clientWith({ error: { message: 'Tool API unavailable' } }, 503);

    await expect(client.call('exec', {})).rejects.toMatchObject({
      name:       'WorkflowToolCallFailure',
      message:    'meta/exec failed: HTTP 503: Tool API unavailable',
      httpStatus: 503,
    });
  });
});

describe('WorkflowToolClient canonical targets (S3b #4688)', () => {
  // risk: permissions — every call is routed to the canonical category/tool the capability was minted for.
  it.each([
    ['exec', '/internal/tools/meta/exec'],
    ['notify_user', '/internal/tools/notify/notify_user'],
    ['notify/notify_user', '/internal/tools/notify/notify_user'],
    ['agents/spawn_agent', '/internal/tools/meta/spawn_agent'],
    ['browser/browser_wait', '/internal/tools/browser/wait'],
    ['acme_crm/list_leads', '/internal/tools/acme_crm/list_leads'],
  ])('routes %s to %s', async(tool, path) => {
    const request = requestWith({ success: true, result: 'ok' });
    const client = new WorkflowToolClient('synthetic-run-token', 'http://manager.invalid', request as unknown as typeof fetch);

    await client.call(tool, {});

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe(`http://manager.invalid${ path }`);
  });

  // risk: permissions — an unknown name is refused before any request, never guessed as meta/*.
  it.each(['definitely_not_a_tool', 'github/wait'])('rejects %s with WorkflowToolTargetError and sends nothing', async(tool) => {
    const request = requestWith({ success: true, result: 'ok' });
    const client = new WorkflowToolClient('synthetic-run-token', 'http://manager.invalid', request as unknown as typeof fetch);

    await expect(client.call(tool, {})).rejects.toBeInstanceOf(WorkflowToolTargetError);
    expect(request).not.toHaveBeenCalled();
  });
});

describe('WorkflowToolClient failure classification (S3b #4688)', () => {
  // risk: routine reliability — a nested BaseTool failure keeps its exit code and message (#4521 lost-message bug).
  it('rejects a nested exec failure with its exit code and text', async() => {
    const client = clientWith({ success: true, result: { toolName: 'exec', success: false, result: 'Command failed with exit code 2: boom' } });
    const failure = await client.call('exec', {}).catch((error: unknown) => error) as WorkflowToolCallFailure;

    expect(failure).toBeInstanceOf(WorkflowToolCallFailure);
    expect(failure.message).toContain('exit code 2');
    expect(failure.message).toContain('boom');
    expect(failure.exitCode).toBe(2);
  });

  // risk: routine reliability — every failure shape the classifier knows fails the call.
  it.each([
    [{ ok: false, error: 'nope' }, 'meta/exec failed: nope'],
    [{ exitCode: 3, stderr: 'bad' }, 'Exit code 3'],
    [{ exit_code: '3' }, 'Exit code 3'],
    [{ error: 'kaput' }, 'kaput'],
  ])('rejects %j', async(body, text) => {
    await expect(clientWith(body).call('exec', {})).rejects.toThrow(text);
  });

  // risk: false positive — check_agent_jobs data that says a job failed is not a failed tool call.
  it('resolves check_agent_jobs data whose status is failed', async() => {
    await expect(clientWith({ success: true, result: { status: 'failed' } }).call('agents/check_agent_jobs', { jobId: 'j' })).resolves.toEqual({ status: 'failed' });
  });

  // risk: routine reliability — a plain-text body keeps the real command failure.
  it('rejects a plain-text command failure body with its exit code', async() => {
    const failure = await clientWith('Command failed with exit code 2: x').call('exec', {}).catch((error: unknown) => error) as WorkflowToolCallFailure;

    expect(failure).toBeInstanceOf(WorkflowToolCallFailure);
    expect(failure.exitCode).toBe(2);
  });

  // risk: routine reliability — a non-JSON fallback page is never treated as a result.
  it('rejects an HTML body as a non-JSON response', async() => {
    await expect(clientWith('<html>oops</html>').call('exec', {})).rejects.toThrow('non-JSON response (HTTP 200): <html>oops</html>');
  });

  // risk: secrets — an HTTP error body never leaks credentials into the run error.
  it('redacts secrets from an HTTP 500 error body', async() => {
    const failure = await clientWith({ error: 'Bearer abc.def secret=xyz' }, 500).call('exec', {}).catch((error: unknown) => error) as Error;

    expect(failure).toBeInstanceOf(WorkflowToolCallFailure);
    expect(failure.message).not.toContain('abc.def');
    expect(failure.message).not.toContain('xyz');
  });
});
