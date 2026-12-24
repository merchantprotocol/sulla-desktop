// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentLivenessReconciler } from '../../../app/Services/AgentLivenessReconciler';
import { AgentTaskActivityProjector } from '../../../app/Services/AgentTaskActivityProjector';
import { ReturnedTaskSettlement, type ReturnedTaskSettlementPorts } from '../../../services/ReturnedTaskSettlement';

import type { AgentJob, AgentJobResult, AgentJobTask } from '../../../tools/agents/jobRegistry';

const ACCEPTED: AgentJobResult = {
  label: 'Worker', status: 'completed', output: 'accepted contract', threadId: 'worker-thread',
  contract: 'result', result: { answer: 42 },
};

function returnedJob(overrides: Partial<AgentJobTask> = {}): AgentJob {
  const task: AgentJobTask = {
    agentId: 'codex-sol-worker', label: 'Worker', prompt: 'work', threadId: 'worker-thread',
    status: 'parked', startedAt: 1_000, returnedAt: 2_000, acceptedResult: ACCEPTED,
    completionDeliveredAt: 2_100, ...overrides,
  };
  return {
    jobId: 'returned-parked', status: 'parked', createdAt: 1_000, finishedAt: null,
    taskCount: 1, results: [], tasks: [task], visibility: 'hidden', completionDeliveredAt: 2_100,
  };
}

function stateFor(job: AgentJob) {
  return { jobsBeforeReady: vi.fn(async() => [structuredClone(job)]) } as any;
}

describe('returned parked task reconciliation', () => {
  it('settles a returned parked task without waiting for container removal and completes without redelivery', async() => {
    // risk: lifecycle/data accuracy — a returned worker stays parked forever or the accepted result is delivered twice.
    let durable = returnedJob();
    const delivered: AgentJobResult[][] = [];
    const completeJob = vi.fn(async(_jobId: string, results: AgentJobResult[]) => {
      durable = { ...durable, status: 'completed', finishedAt: 3_000, results };
    });
    const ports: ReturnedTaskSettlementPorts = {
      getJob: async() => structuredClone(durable),
      liveJobs: async() => [structuredClone(durable)],
      resultFor: (_task, label, threadId) => ({ label, status: 'completed', output: 'reconstructed', threadId }),
      recordTaskCompletionOnce: async(_jobId, taskIndex, result) => {
        const task = durable.tasks[taskIndex];
        if (!task || task.completion) return false;
        const winning = task.acceptedResult ?? result;
        durable = {
          ...durable,
          results: durable.tasks.map((_sibling, index) => index === taskIndex ? winning : durable.results[index]).filter(Boolean) as AgentJobResult[],
          tasks: durable.tasks.map((sibling, index) => index === taskIndex
            ? { ...sibling, status: winning.status, completion: winning, finishedAt: sibling.finishedAt ?? 2_500 }
            : sibling),
        };
        return true;
      },
      deliver: async(_job, results) => { delivered.push(results); return true },
      completeJob,
      hasLiveRunner: vi.fn(() => false),
    };
    const settlement = new ReturnedTaskSettlement(ports);
    const container = vi.fn(async() => true);
    const reconciler = new AgentLivenessReconciler(stateFor(durable), {
      graph: () => false, container, lastCheckin: async() => null,
    }, new AgentTaskActivityProjector({ lastActivityAt: () => undefined }), Date.now, {}, undefined, undefined, settlement);

    await reconciler.reconcile();

    expect(durable.status).toBe('completed');
    expect(durable.tasks[0].completion).toEqual(ACCEPTED);
    expect(completeJob).toHaveBeenCalledOnce();
    expect(delivered).toEqual([]);
    expect(container).not.toHaveBeenCalled();
  });

  it('leaves a returned BLOCKED result untouched while it waits on the human', async() => {
    // risk: consent/liveness — a BLOCKED contract waiting for the human is auto-completed or its decision wait is erased.
    const blocked: AgentJobResult = { ...ACCEPTED, status: 'blocked', output: 'needs a human decision' };
    const job = returnedJob({ status: 'blocked', acceptedResult: blocked, completion: blocked, result: { status: 'blocked' }, finishedAt: 2_000 });
    const settle = vi.fn(async() => true);
    const container = vi.fn(async() => false);
    const reconciler = new AgentLivenessReconciler(stateFor(job), {
      graph: () => false, container, lastCheckin: async() => null,
    }, new AgentTaskActivityProjector({ lastActivityAt: () => undefined }), Date.now, {}, undefined, undefined, { settle });

    await reconciler.reconcile();

    expect(settle).not.toHaveBeenCalled();
    expect(container).not.toHaveBeenCalled();
    expect(job.tasks[0]).toMatchObject({ status: 'blocked', completion: blocked });
  });
});
