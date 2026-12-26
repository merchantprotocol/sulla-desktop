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

import { buildWakeContent, JobCompletionDelivery, returnedJobResult } from '../../tools/agents/jobDelivery';
import { AgentCompletionInboxService } from '../../app/Services/AgentCompletionInboxService';
import { CompletionFormatter } from '../../app/Services/CompletionFormatter';
import { CompletionIdleDispatcher } from '../../app/Services/CompletionIdleDispatcher';
import { FailedManagerCompletionRerouter } from '../../services/FailedManagerCompletionRerouter';
import type { AgentJob } from '../../tools/agents/jobRegistry';

describe('orphaned child job delivery', () => {
  it('renders one body for one default-contract result without collapsing distinct child results by text', () => {
    // risk: duplicate result — the same accepted child identity must not render its summary and output as two replies.
    const marker = 'TRANSCRIPT-QA-DONE';
    const task: any = {
      agentId: 'worker', label: 'worker', prompt: 'work', status: 'completed', threadId: 'child-thread',
      contract: { name: 'result' }, summary: marker,
      result: { status: 'completed', summary: marker, output: marker },
    };

    const result = returnedJobResult(task, 'worker', 'child-thread');
    const parentInput = buildWakeContent('child-job', [result]);

    expect(result.output).toBe(marker);
    expect(parentInput.match(/TRANSCRIPT-QA-DONE/g)).toHaveLength(1);

    const summaryOnly = returnedJobResult({ ...task, result: { status: 'completed', summary: marker }, summary: marker }, 'worker', 'child-thread');
    expect(summaryOnly.output).toBe(marker);

    const structuredTask: any = {
      ...task,
      summary: 'Fixed X in PR #1',
      result: { status: 'completed', summary: 'Fixed X in PR #1', output: { pr: '#1' } },
    };
    const structuredResult = returnedJobResult(structuredTask, 'worker', 'child-thread');
    const structuredParentInput = buildWakeContent('structured-child-job', [structuredResult]);
    expect(structuredParentInput).toContain('Fixed X in PR #1');
    expect(structuredParentInput).toContain('"pr": "#1"');

    // Identical text from two task identities is still two valid results; no text-based dedupe is allowed.
    const secondChildResult = { ...result, label: 'second worker' };
    const twoParentInputs = buildWakeContent('two-child-job', [result, secondChildResult]);
    expect(twoParentInputs.match(/TRANSCRIPT-QA-DONE/g)).toHaveLength(2);
  });

  it('uses one CompletionKey producer id for accepted return and normal runner settlement', async() => {
    // risk: accepting a result before runner exit must not create a second parent-visible input when settlement later repeats it.
    deliveryEffects.enqueueAgentCompletion.mockClear();
    deliveryEffects.send.mockClear();
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    deliveryEffects.enqueueAgentCompletion.mockImplementation(async(...args: any[]) =>
      inbox.enqueue(args[0], args[1], args[2]));
    const accepted = { label: 'worker', status: 'completed' as const, output: 'accepted result', threadId: 'child-thread' };
    const task: any = { agentId: 'worker', label: 'worker', prompt: 'work', status: 'running', threadId: 'child-thread', returnedAt: 10, acceptedResult: accepted };
    const job: AgentJob = {
      jobId: 'accepted-job', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1,
      results: [], parentChannel: 'coding-manager', parentThreadId: 'parent-thread', tasks: [task],
    };
    const jobs = { findTaskByThread: vi.fn(async() => undefined), appendOrphanNotice: vi.fn(async() => true) };
    const delivery = new JobCompletionDelivery(jobs, { build: vi.fn(async() => undefined) } as any);

    await delivery.deliverAccepted(job, 0);
    await delivery.deliver(job, [accepted], 0);

    expect(deliveryEffects.enqueueAgentCompletion.mock.calls.map(call =>
      (call as unknown as [string, string, { inputProducerId: string }])[2].inputProducerId)).toEqual([
      'completion:accepted-job:0', 'completion:accepted-job:0',
    ]);
    const parentInputs = inbox.take('coding-manager', 'parent-thread');
    expect(parentInputs).toHaveLength(1);
    expect(parentInputs[0].inputProducerId).toBe('completion:accepted-job:0');
    expect(parentInputs[0].acceptedResult).toBe(true);
  });

  it('keeps the child completion producer identity when a failed manager reroutes it', async() => {
    // risk: salvage routing must not give one child result a second logical reply identity.
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));
    const rerouter = new FailedManagerCompletionRerouter({
      transfer: (source, channel, threadId, entry) => inbox.transfer(source, channel, threadId, entry),
    });
    const manager: any = { jobId: 'failed-manager', parentChannel: 'grandparent', parentThreadId: 'grandparent-thread', tasks: [] };

    await rerouter.route(manager, 1, 'runner failed', [{
      jobId: 'orphan-child', taskIndex: 2, results: [{ label: 'child', status: 'completed', output: 'result', threadId: 'child-thread' }],
    }]);

    const [input] = inbox.take('grandparent', 'grandparent-thread');
    expect(input.dedupeKey).toBeUndefined();
    expect(input.orphanedFrom).toEqual({ managerJobId: 'failed-manager', taskIndex: 1, reason: 'runner failed' });
    expect(input.inputProducerId).toBe('completion:orphan-child:2');
  });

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

  it('delivers a detached child directly to its reused completed chat instead of orphaning it onto the old job', async() => {
    // risk: a child launched from a reused completed delegated chat gets captured as an orphan and never wakes the active tab.
    deliveryEffects.enqueueAgentCompletion.mockReset();
    deliveryEffects.enqueueAgentCompletion.mockResolvedValue(true);
    deliveryEffects.send.mockClear();
    const completedOwner: AgentJob = {
      jobId: 'completed-owner', status: 'completed', createdAt: 1, finishedAt: 10, taskCount: 1, results: [],
      parentChannel: 'sulla-desktop', parentThreadId: 'old-root-thread',
      tasks: [{ agentId: 'account-manager', label: 'old task', prompt: 'old', status: 'completed', threadId: 'reused-tab' }],
    };
    const jobs = {
      findTaskByThread: vi.fn(async(threadId: string) => threadId === 'reused-tab' ? { job: completedOwner, taskIndex: 0 } : undefined),
      appendOrphanNotice: vi.fn(async() => true),
    };
    const delivery = new JobCompletionDelivery(jobs, { build: vi.fn(async() => undefined) } as any);
    const result = { label: 'new worker', status: 'completed' as const, output: 'done for reused chat', threadId: 'child-thread' };
    const detachedChild: AgentJob = {
      jobId: 'detached-child', status: 'completed', createdAt: 50, finishedAt: 60, taskCount: 1, results: [result],
      parentChannel: 'account-manager', parentThreadId: 'reused-tab', parentJobId: null, parentTaskIndex: null,
      tasks: [{ agentId: 'coding-manager', label: 'new worker', prompt: 'work', status: 'completed', threadId: 'child-thread', returnedAt: 55, acceptedResult: result }],
      ...({ parentJobDetached: true } as any),
    };

    expect(await delivery.deliver(detachedChild, [result], 0)).toBe(true);
    expect(jobs.appendOrphanNotice).not.toHaveBeenCalled();
    expect(deliveryEffects.send).toHaveBeenCalledWith('account-manager', expect.objectContaining({
      type: 'chat_message', data: expect.objectContaining({ threadId: 'reused-tab' }),
    }));
    expect(deliveryEffects.enqueueAgentCompletion).toHaveBeenCalledWith('account-manager', 'reused-tab', expect.objectContaining({
      jobId: 'detached-child', taskIndex: 0, detachedFromParentJob: true,
    }));

    deliveryEffects.enqueueAgentCompletion.mockClear();
    expect(await delivery.deliverAccepted(detachedChild, 0)).toBe(true);
    expect(deliveryEffects.enqueueAgentCompletion).toHaveBeenCalledWith('account-manager', 'reused-tab', expect.objectContaining({
      jobId: 'detached-child', taskIndex: 0, acceptedResult: true, detachedFromParentJob: true,
    }));

    // True orphaned child (not detached) still records an orphan notice and reroutes to the old root.
    deliveryEffects.enqueueAgentCompletion.mockClear();
    const trueOrphan: AgentJob = {
      jobId: 'true-orphan', status: 'completed', createdAt: 5, finishedAt: 60, taskCount: 1, results: [result],
      parentChannel: 'account-manager', parentThreadId: 'reused-tab', parentJobId: 'completed-owner', parentTaskIndex: 0,
      tasks: [{ agentId: 'coding-manager', label: 'old worker', prompt: 'work', status: 'completed', threadId: 'old-child-thread' }],
    };
    expect(await delivery.deliver(trueOrphan, [result], 0)).toBe(true);
    expect(jobs.appendOrphanNotice).toHaveBeenCalledWith('completed-owner', expect.objectContaining({ childJobId: 'true-orphan' }));
    expect(deliveryEffects.enqueueAgentCompletion).toHaveBeenCalledWith('sulla-desktop', 'old-root-thread', expect.objectContaining({
      jobId: 'true-orphan', failureReason: expect.stringContaining('orphaned child result'),
    }));
  });
});
