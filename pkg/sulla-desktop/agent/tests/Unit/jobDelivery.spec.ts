// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const deliveryEffects = vi.hoisted(() => ({
  enqueueAgentCompletion: vi.fn(async() => true),
  send: vi.fn(),
}));

vi.mock('../../services/AgentCompletionInbox', () => ({ enqueueAgentCompletion: deliveryEffects.enqueueAgentCompletion }));
vi.mock('../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: deliveryEffects.send }) }));

import { buildWakeContent, JobCompletionDelivery } from '../../tools/agents/jobDelivery';
import type { AgentJob } from '../../tools/agents/jobRegistry';

describe('orphaned child job delivery', () => {
  it('includes a recovered child result while retaining the orphan reason', () => {
    // risk: a recovered child contract gets hidden behind the manager failure notice
    const content = buildWakeContent('child-job', [{
      label: 'worker', status: 'completed', output: '[orphaned from failed manager manager-job#0: empty wake] answer: 42', threadId: 'child-thread',
    }], 'orphaned child result: manager failed');

    expect(content).toContain('orphaned child result: manager failed');
    expect(content).toContain('orphaned from failed manager manager-job#0');
    expect(content).toContain('answer: 42');
  });

  it('keeps a late stopped-task result persisted without handing off a second parent wake', async() => {
    // risk: lifecycle — a slow runner result after an immediate stop notice must not enqueue a duplicate parent turn.
    deliveryEffects.enqueueAgentCompletion.mockClear();
    deliveryEffects.send.mockClear();
    const cards = { build: vi.fn(async() => undefined) };
    const jobs = { findTaskByThread: vi.fn(async() => undefined), appendOrphanNotice: vi.fn(async() => true) };
    const delivery = new JobCompletionDelivery(jobs, cards as any);
    const job: AgentJob = {
      jobId: 'stopped-child', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [],
      parentChannel: 'sulla-desktop', parentThreadId: 'parent-thread',
      tasks: [{ agentId: 'worker', label: 'worker', prompt: 'work', status: 'stopped', threadId: 'child-thread',
        parentLifecycleWakeOwner: 'lifecycle' }],
    };
    const result = { label: 'worker', status: 'completed' as const, output: 'late result', threadId: 'child-thread' };

    expect(await delivery.deliver(job, [result], 0)).toBe(true);

    expect(cards.build).not.toHaveBeenCalled();
    expect(jobs.findTaskByThread).not.toHaveBeenCalled();
    expect(deliveryEffects.send).not.toHaveBeenCalled();
    expect(deliveryEffects.enqueueAgentCompletion).not.toHaveBeenCalled();
  });

  it('reroutes an accepted child result past its terminal manager without changing its task identity', async() => {
    // risk: a durably accepted result must not be stranded on a terminal manager or delivered to the wrong parent.
    deliveryEffects.enqueueAgentCompletion.mockClear();
    const accepted = { label: 'worker', status: 'completed' as const, output: 'accepted result', threadId: 'child-thread' };
    const child: AgentJob = {
      jobId: 'accepted-child', status: 'running', createdAt: 1, finishedAt: null, taskCount: 3, results: [],
      parentChannel: 'manager-channel', parentThreadId: 'terminal-manager-thread',
      tasks: [
        { agentId: 'worker', label: 'unused-0', prompt: 'work', status: 'running', threadId: 'unused-0' },
        { agentId: 'worker', label: 'unused-1', prompt: 'work', status: 'running', threadId: 'unused-1' },
        { agentId: 'worker', label: 'worker', prompt: 'work', status: 'running', threadId: 'child-thread', returnedAt: 42, acceptedResult: accepted },
      ],
    };
    const manager: AgentJob = {
      jobId: 'terminal-manager', status: 'failed', createdAt: 1, finishedAt: 2, taskCount: 3, results: [],
      parentChannel: 'ancestor-channel', parentThreadId: 'ancestor-thread', error: 'manager failed',
      tasks: [
        { agentId: 'manager', label: 'unused-0', prompt: 'manage', status: 'error', threadId: 'unused-manager-0' },
        { agentId: 'manager', label: 'unused-1', prompt: 'manage', status: 'error', threadId: 'unused-manager-1' },
        { agentId: 'manager', label: 'manager', prompt: 'manage', status: 'error', threadId: 'terminal-manager-thread' },
      ],
    };
    const jobs = {
      findTaskByThread: vi.fn(async() => ({ job: manager, taskIndex: 2 })),
      appendOrphanNotice: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
    };
    const delivery = new JobCompletionDelivery(jobs, { build: vi.fn(async() => undefined) } as any);

    expect(await delivery.deliverAccepted(child, 2)).toBe(true);
    expect(await delivery.deliverAccepted(child, 2)).toBe(true);

    expect(jobs.findTaskByThread).toHaveBeenCalledWith('terminal-manager-thread');
    expect(jobs.appendOrphanNotice).toHaveBeenCalledTimes(2);
    expect(deliveryEffects.enqueueAgentCompletion).toHaveBeenCalledTimes(1);
    expect(deliveryEffects.enqueueAgentCompletion).toHaveBeenCalledWith('ancestor-channel', 'ancestor-thread', expect.objectContaining({
      jobId: 'accepted-child',
      taskIndex: 2,
      acceptedResult: true,
      queuedAtMs: 42,
      failureReason: expect.stringContaining('orphaned child result'),
      results: [expect.objectContaining({ output: expect.stringContaining('orphaned from failed manager terminal-manager#2') })],
    }));
  });
});
