// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { agentContainerRuntimeRegistry } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { executionTargetFor } from '@pkg/agent/tools/executionTargets';
import { buildGraphToolHandler } from '@pkg/main/graphToolSurface';
import { issueCapabilityToken, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';

describe('graph controller tool context', () => {
  it('passes signed parent provenance to spawn_agent without rebinding its controller target', async() => {
    // risk: container parents at the soft cap deadlock, or controller tools are rebound to agent-local execution
    const key = Buffer.alloc(32, 23);
    const token = issueCapabilityToken({
      sub: 'owner', pod_id: 'parent-pod', job_id: 'parent-job', task_index: 0,
      thread_id: 'parent-thread', device_id: 'device-1', container_generation_id: 'generation-1', scopes: ['*'],
    }, key);
    const context = { ...await verifyCapabilityToken(token, key), request_id: 'spawn-request' };
    const worker: any = {
      name: 'spawn_agent', metadata: { category: 'agents' },
      call: vi.fn(async() => ({ success: true, result: 'accepted' })),
    };
    const withRuntime = vi.spyOn(agentContainerRuntimeRegistry, 'withRuntime');
    const execution: any = {
      state: { metadata: { allowedToolNames: ['spawn_agent'] } },
      executionContext: context,
      resolveClerkCaller: vi.fn(),
      executionTarget: (tool: string) => executionTargetFor('agents', tool),
    };
    const handler = buildGraphToolHandler(['spawn_agent'], async() => worker, execution, { allowsTool: () => true } as any);
    const signal = new AbortController().signal;
    try {
      expect(executionTargetFor('agents', 'spawn_agent')).toBe('controller');
      await expect(handler({ tool: 'spawn_agent', args: {} }, { signal })).resolves.toMatchObject({ content: [{ text: 'accepted' }] });
      expect(worker.executionContext).toEqual(context);
      expect(worker.call).toHaveBeenCalledOnce();
      expect(withRuntime).not.toHaveBeenCalled();

      execution.executionContext = undefined;
      await handler({ tool: 'spawn_agent', args: {} }, { signal });
      expect(worker.executionContext).toBeUndefined();
    } finally { withRuntime.mockRestore() }
  });
});
