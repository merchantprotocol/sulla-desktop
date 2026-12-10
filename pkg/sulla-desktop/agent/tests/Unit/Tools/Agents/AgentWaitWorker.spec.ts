// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  taskForThread: vi.fn(async(_threadId: string): Promise<any> => null),
  park: vi.fn(async() => undefined),
}));

vi.mock('../../../../database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: runtime.taskForThread },
}));
vi.mock('../../../../services/AgentWaitServices', () => ({
  agentWaitProvider: { parking: { park: runtime.park } },
}));

import { AgentWaitWorker } from '../../../../tools/agents/wait';

const invokeWait = (input: Record<string, unknown>, metadata: Record<string, unknown> = { threadId: 'worker-thread' }) => {
  const worker = new AgentWaitWorker();
  worker.schemaDef = { seconds: { type: 'number' }, reason: { type: 'string', optional: true } };
  return worker.invoke(input, { metadata } as any);
};

function target(taskStatus: string, threadId = 'worker-thread') {
  runtime.taskForThread.mockResolvedValue({
    jobId: 'durable-job', taskIndex: 2, threadId, taskStatus, jobStatus: 'running',
  });
}

describe('AgentWaitWorker', () => {
  beforeEach(() => {
    runtime.taskForThread.mockReset();
    runtime.taskForThread.mockResolvedValue(null);
    runtime.park.mockReset();
    runtime.park.mockResolvedValue(undefined);
  });

  it.each([
    { status: 'running', seconds: 5, reason: '' },
    { status: 'parked', seconds: 8 * 60 * 60, reason: undefined },
  ])('parks an exact durable $status task even when delegatedJobId is absent', async({ status, seconds, reason }) => {
    // risk: restart-cleared metadata would otherwise prevent a manager from parking an active worker thread.
    target(status);
    const result = await invokeWait({ seconds, reason });
    expect(result.success).toBe(true);
    expect(runtime.taskForThread).toHaveBeenCalledWith('worker-thread');
    expect(runtime.park).toHaveBeenCalledWith('durable-job', 2, expect.objectContaining({
      seconds, reason: reason || 'Waiting for a scheduled check.',
    }));
  });

  it('refuses an unknown or mismatched thread without parking another task', async() => {
    // risk: a thread lookup bug could park a sibling worker instead of the caller.
    const unknown = await invokeWait({ seconds: 5 });
    expect(unknown.success).toBe(false);
    expect(unknown.result).toContain('not an open delegated task');

    runtime.taskForThread.mockResolvedValue({ jobId: 'durable-job', taskIndex: 2, threadId: 'different-thread', taskStatus: 'running' });
    const mismatched = await invokeWait({ seconds: 5 });
    expect(mismatched.success).toBe(false);
    expect(mismatched.result).toContain('not an open delegated task');
    expect(runtime.park).not.toHaveBeenCalled();
  });

  it('refuses terminal tasks and clearly identifies a missing thread id', async() => {
    // risk: a settled worker can leave a durable timer that later wakes the wrong lifecycle.
    target('completed');
    const terminal = await invokeWait({ seconds: 5 });
    expect(terminal.success).toBe(false);
    expect(runtime.park).not.toHaveBeenCalled();

    const missing = await invokeWait({ seconds: 5 }, {});
    expect(missing.success).toBe(false);
    expect(missing.result).toContain('state.metadata.threadId is missing');
  });
});
