// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { agentToolManifests } from '../../../../tools/agents/manifests';
import { AgentWaitWorker } from '../../../../tools/agents/wait';
import { toolDecisionPort, UnavailableToolDecisionPort, type ToolDecisionPort } from '../../../../tools/toolDecisionPort';

const runtime = vi.hoisted(() => ({
  taskForThread: vi.fn((_threadId: string): Promise<any> => Promise.resolve(null)),
  park:          vi.fn((): Promise<any> => Promise.resolve(undefined)),
}));

vi.mock('../../../../database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: runtime.taskForThread },
}));
vi.mock('../../../../services/AgentWaitServices', () => ({
  agentWaitProvider: { parking: { park: runtime.park } },
}));

const invokeWait = (input: Record<string, unknown>, metadata: Record<string, unknown> = { threadId: 'worker-thread' }) => {
  const worker = new AgentWaitWorker();
  const manifest = agentToolManifests.find(tool => tool.name === 'wait');
  worker.schemaDef = manifest?.schemaDef ?? { seconds: { type: 'number' }, reason: { type: 'string' } };
  return worker.invoke(input, { metadata } as any);
};

function target(taskStatus: string, threadId = 'worker-thread') {
  runtime.taskForThread.mockResolvedValue({
    jobId: 'durable-job', taskIndex: 2, threadId, taskStatus, jobStatus: 'running',
  });
}

class NoApprovalNeededPort implements ToolDecisionPort {
  requiresApproval(): Promise<boolean> {
    return Promise.resolve(false);
  }

  request(): Promise<never> {
    return Promise.reject(new Error('unexpected approval request'));
  }
}

describe('AgentWaitWorker', () => {
  beforeEach(() => {
    toolDecisionPort.register(new NoApprovalNeededPort());
    runtime.taskForThread.mockReset();
    runtime.taskForThread.mockResolvedValue(null);
    runtime.park.mockReset();
    runtime.park.mockResolvedValue(undefined);
  });

  afterEach(() => {
    toolDecisionPort.register(new UnavailableToolDecisionPort());
  });

  it('declares reason as required in the wait tool manifest (T2-7)', () => {
    const manifest = agentToolManifests.find(tool => tool.name === 'wait');
    expect(manifest).toBeDefined();
    expect((manifest?.schemaDef?.reason as { optional?: boolean })?.optional).not.toBe(true);
  });
  it.each([
    { status: 'running', seconds: 5, reason: 'FE CI running on cecd3fb' },
    { status: 'parked', seconds: 8 * 60 * 60, reason: 'Waiting for staging deployment rollout' },
  ])('parks an exact durable $status task with an explicit plain-English reason', async({ status, seconds, reason }) => {
    // risk: restart-cleared metadata would otherwise prevent a manager from parking an active worker thread.
    target(status);
    const result = await invokeWait({ seconds, reason });
    expect(result.success).toBe(true);
    expect(runtime.taskForThread).toHaveBeenCalledWith('worker-thread');
    expect(runtime.park).toHaveBeenCalledWith('durable-job', 2, expect.objectContaining({
      seconds, reason,
    }));
  });

  it('rejects missing or whitespace-only wait reasons without parking (T2-7)', async() => {
    target('running');
    const blank = await invokeWait({ seconds: 120, reason: '   ' });
    expect(blank.success).toBe(false);
    expect(blank.result).toMatch(/reason/i);
    expect(runtime.park).not.toHaveBeenCalled();

    await expect(invokeWait({ seconds: 120 })).rejects.toThrow(/Missing required field: reason/i);
    expect(runtime.park).not.toHaveBeenCalled();
  });

  it('refuses an unknown or mismatched thread without parking another task', async() => {
    // risk: a thread lookup bug could park a sibling worker instead of the caller.
    const unknown = await invokeWait({ seconds: 5, reason: 'Waiting for CI checks' });
    expect(unknown.success).toBe(false);
    expect(unknown.result).toContain('not an open delegated task');

    runtime.taskForThread.mockResolvedValue({ jobId: 'durable-job', taskIndex: 2, threadId: 'different-thread', taskStatus: 'running' });
    const mismatched = await invokeWait({ seconds: 5, reason: 'Waiting for CI checks' });
    expect(mismatched.success).toBe(false);
    expect(mismatched.result).toContain('not an open delegated task');
    expect(runtime.park).not.toHaveBeenCalled();
  });

  it('refuses terminal tasks and clearly identifies a missing thread id', async() => {
    // risk: a settled worker can leave a durable timer that later wakes the wrong lifecycle.
    target('completed');
    const terminal = await invokeWait({ seconds: 5, reason: 'Waiting for CI checks' });
    expect(terminal.success).toBe(false);
    expect(runtime.park).not.toHaveBeenCalled();

    const missing = await invokeWait({ seconds: 5, reason: 'Waiting for CI checks' }, {});
    expect(missing.success).toBe(false);
    expect(missing.result).toContain('state.metadata.threadId is missing');
  });

  // Story: agents/wait reports the authoritative PostgreSQL wakeAt returned by parking rather than host wall-clock time
  // Asked: 2026-12-15 · Source: Projects/sulla-desktop/BUG-manager-double-resume.md (live acceptance failures on afec44f564)
  // Catches: wait tool reporting skewed host request.wakeAt instead of the persisted DB wakeAt
  it('formats scheduled.wakeAt from parking in its response when available', async() => {
    target('running');
    const dbWakeAt = new Date('2026-12-17T15:30:45.000Z');
    runtime.park.mockResolvedValue({
      waitId:      'wait-db',
      jobId:       'durable-job',
      taskIndex:   2,
      wakeAt:      dbWakeAt,
      reason:      'check CI',
      state:       'scheduled',
      dbNow:       new Date('2026-12-17T15:30:00.000Z'),
      remainingMs: 45_000,
    });

    const result = await invokeWait({ seconds: 45, reason: 'check CI' });
    expect(result.success).toBe(true);
    expect(result.result).toContain(dbWakeAt.toISOString());
  });
});
