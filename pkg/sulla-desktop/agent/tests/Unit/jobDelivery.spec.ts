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
});
