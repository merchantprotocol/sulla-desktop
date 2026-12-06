// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { AgentCompletionInboxService } from '../../app/Services/AgentCompletionInboxService';
import { AgentCompletionRecoveryService } from '../../app/Services/AgentCompletionRecoveryService';
import { CompletionFormatter } from '../../app/Services/CompletionFormatter';
import { CompletionIdleDispatcher } from '../../app/Services/CompletionIdleDispatcher';
import { AcceptedResultHandoff, JobCompletionDelivery } from '../../tools/agents/jobDelivery';
import type { AgentJob, AgentJobResult, AgentJobTask, OrphanedChildNotice } from '../../tools/agents/jobRegistry';
import type { OrphanedChildJobStore, PersistedParentLineage } from '../../services/OrphanedChildResultService';

class InMemoryOrphanedChildJobStore implements OrphanedChildJobStore {
  readonly jobs = new Map<string, AgentJob>();
  readonly notices: Array<{ jobId: string; notice: OrphanedChildNotice }> = [];
  appendAttempts = 0;

  add(...jobs: AgentJob[]): void {
    for (const job of jobs) this.jobs.set(job.jobId, job);
  }

  async findPersistedTaskByIdentity(jobId: string, taskIndex: number, threadId: string): Promise<{ job: AgentJob; taskIndex: number } | undefined> {
    const job = this.jobs.get(jobId);
    return job?.tasks[taskIndex]?.threadId === threadId ? { job, taskIndex } : undefined;
  }

  async hasPersistedTaskThread(threadId: string): Promise<boolean> {
    return [...this.jobs.values()].some(job => job.tasks.some(task => task?.threadId === threadId));
  }

  async findPersistedParentLineage(jobId: string): Promise<PersistedParentLineage | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    return {
      parentChannel: job.parentChannel ?? null,
      parentThreadId: job.parentThreadId ?? null,
      parentJobId: job.parentJobId ?? null,
      parentTaskIndex: job.parentTaskIndex ?? null,
    };
  }

  async appendOrphanNotice(jobId: string, notice: OrphanedChildNotice): Promise<boolean> {
    this.appendAttempts++;
    const exists = this.notices.some(entry => entry.jobId === jobId && entry.notice.childJobId === notice.childJobId && entry.notice.taskIndex === notice.taskIndex);
    if (exists) return false;
    this.notices.push({ jobId, notice });
    return true;
  }
}

class CompletionHarness {
  readonly inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(8_000));

  delivery(store: InMemoryOrphanedChildJobStore, queue?: Pick<AgentCompletionInboxService, 'enqueue'>): JobCompletionDelivery {
    return new JobCompletionDelivery(store, { build: vi.fn(async() => undefined) } as any, queue ?? this.inbox);
  }
}

const task = (agentId: string, label: string, threadId: string, status: AgentJobTask['status'] = 'running'): AgentJobTask => ({
  agentId, label, prompt: 'synthetic work', threadId, status,
});

const job = (
  jobId: string,
  status: AgentJob['status'],
  parentThreadId: string,
  parentChannel: string,
  parentJobId: string | null,
  parentTaskIndex: number | null,
  tasks: AgentJobTask[],
  error?: string,
): AgentJob => ({
  jobId, status, createdAt: 1, finishedAt: status === 'running' || status === 'parked' ? null : 2,
  taskCount: tasks.length, results: [], tasks, parentThreadId, parentChannel, parentJobId, parentTaskIndex, error,
});

const accepted = (threadId: string): AgentJobResult => ({
  label: 'worker', status: 'completed', output: 'contract body: answer 42', threadId,
  contract: 'result', result: { answer: 42 },
});

const childJob = (parentJobId: string, parentTaskIndex: number, parentThreadId: string, taskIndex = 2): AgentJob => {
  const tasks = [task('worker', 'unused-0', 'unused-0'), task('worker', 'unused-1', 'unused-1'), task('worker', 'worker-thread')];
  const selected = tasks[taskIndex] ?? task('worker', 'worker', 'worker-thread');
  selected.returnedAt = 42;
  selected.acceptedResult = accepted(selected.threadId!);
  tasks[taskIndex] = selected;
  return job('accepted-child', 'running', parentThreadId, 'manager-channel', parentJobId, parentTaskIndex, tasks);
};

const managerTasks = (threadId: string, terminalStatus: AgentJobTask['status'] = 'error', index = 0): AgentJobTask[] => {
  const tasks = [task('manager', 'other-0', 'other-0'), task('manager', 'other-1', 'other-1'), task('manager', 'manager', threadId, terminalStatus)];
  if (index !== 2) {
    const selected = task('manager', 'manager', threadId, terminalStatus);
    tasks[index] = selected;
  }
  return tasks;
};

describe('accepted orphan result routing', () => {
  it('delivers the accepted contract and audit context through the production inbox formatter', async() => {
    // risk: parent acknowledgement without the accepted contract hides the child's business result.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('dead-manager', 'failed', 'root-thread', 'root-channel', null, null,
      managerTasks('dead-manager-thread', 'error', 2), 'manager failed');
    const child = childJob('dead-manager', 2, 'dead-manager-thread', 2);
    store.add(manager, child);
    const delivery = harness.delivery(store);

    expect(await delivery.deliverAccepted(child, 2)).toBe(true);
    const entries = harness.inbox.take('root-channel', 'root-thread');
    const formatted = harness.inbox.format(entries);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ jobId: 'accepted-child', taskIndex: 2, acceptedResult: true });
    expect(formatted).toContain('contract body: answer 42');
    expect(formatted).toContain('[delivery audit context: orphaned child result:');
    expect(formatted).toContain('orphaned from failed manager dead-manager#2');
    expect(formatted).not.toContain('[sub-agent job accepted-child FAILED]');
    expect(store.notices[0].notice).toMatchObject({ managerJobStatus: 'failed', managerTaskStatus: 'error' });
  });

  it('keeps the accepted body ahead of oversized manager diagnostics through the production formatter', async() => {
    // risk: unbounded manager output, wait reasons, or multi-hop context truncates the accepted child contract.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const oversized = 'manager-diagnostic-must-yield/'.repeat(2_000);
    const manager = job('dead-manager', 'failed', 'root-thread', 'root-channel', null, null,
      managerTasks('dead-manager-thread', 'error', 2), oversized);
    manager.tasks[2] = { ...manager.tasks[2], waitReason: oversized };
    const child = childJob('dead-manager', 2, 'dead-manager-thread', 2);
    const contractBody = `accepted-contract-start:${ 'child-answer-'.repeat(200) }:accepted-contract-end`;
    child.tasks[2].acceptedResult = { ...accepted('worker-thread'), output: contractBody };
    store.add(manager, child);

    expect(await harness.delivery(store).deliverAccepted(child, 2)).toBe(true);
    const formatted = harness.inbox.format(harness.inbox.take('root-channel', 'root-thread'));

    expect(formatted).toContain(contractBody);
    expect(formatted).toContain('orphaned from failed manager dead-manager#2');
    expect(formatted.length).toBeLessThanOrEqual(8_000);
  });

  it('retries queue delivery after audit persistence without treating the duplicate notice as receipt', async() => {
    // risk: a durable audit row must not suppress the accepted contract after a failed inbox handoff.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('dead-manager', 'failed', 'root-thread', 'root-channel', null, null, managerTasks('dead-manager-thread'), 'manager failed');
    const child = childJob('dead-manager', 0, 'dead-manager-thread', 1);
    store.add(manager, child);
    let attempts = 0;
    const queue = {
      enqueue: (channel: string, threadId: string, completion: Parameters<AgentCompletionInboxService['enqueue']>[2]) => {
        attempts++;
        if (attempts === 1) throw new Error('simulated inbox handoff failure');
        return harness.inbox.enqueue(channel, threadId, completion);
      },
    };
    const handoff = new AcceptedResultHandoff(harness.delivery(store, queue));

    expect(await handoff.deliver(child, 1)).toBe(false);
    expect(store.appendAttempts).toBe(1);
    expect(harness.inbox.pendingCount()).toBe(0);
    expect(await handoff.deliver(child, 1)).toBe(true);

    expect(store.appendAttempts).toBe(2);
    expect(store.notices).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(harness.inbox.pendingCount()).toBe(1);
  });

  it('still delivers and retries after the audit write succeeds but its refresh throws', async() => {
    // risk: an audit cache-refresh exception must not strand an eligible accepted contract.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('dead-manager', 'failed', 'root-thread', 'root-channel', null, null, managerTasks('dead-manager-thread'), 'manager failed');
    const child = childJob('dead-manager', 0, 'dead-manager-thread', 1);
    store.add(manager, child);
    const append = store.appendOrphanNotice.bind(store);
    store.appendOrphanNotice = async(jobId, notice) => {
      const inserted = await append(jobId, notice);
      if (store.appendAttempts === 1) return Promise.reject(null);
      return inserted;
    };
    const handoff = new AcceptedResultHandoff(harness.delivery(store));

    expect(await handoff.deliver(child, 1)).toBe(true);
    expect(store.notices).toHaveLength(1);
    expect(harness.inbox.pendingCount()).toBe(1);
    expect(await handoff.deliver(child, 1)).toBe(false);

    expect(store.appendAttempts).toBe(2);
    expect(store.notices).toHaveLength(1);
    expect(harness.inbox.take('root-channel', 'root-thread')).toHaveLength(1);
  });

  it('replays an accepted orphan through the same persisted resolver after restart recovery', async() => {
    // risk: a process exit after audit persistence must not replay the contract to its terminal immediate parent.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('dead-manager', 'failed', 'root-thread', 'root-channel', null, null, managerTasks('dead-manager-thread'), 'manager failed');
    const child = childJob('dead-manager', 0, 'dead-manager-thread', 1);
    store.add(manager, child);
    const delivery = harness.delivery(store);
    const source = {
      getPendingCompletions: async() => [child],
      routeAccepted: (job: AgentJob, taskIndex: number, result: AgentJobResult) => delivery.routeAccepted(job, taskIndex, result),
    };
    const recovery = new AgentCompletionRecoveryService(source, harness.inbox, undefined, () => 100);

    await recovery.recover();

    const entries = harness.inbox.take('root-channel', 'root-thread');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ acceptedResult: true, taskIndex: 1, failureReason: expect.stringContaining('orphaned child result') });
    expect(harness.inbox.format(entries)).toContain('contract body: answer 42');
    expect(store.notices).toHaveLength(1);
  });

  it('reroutes a terminal manager task even while a sibling keeps the aggregate job live', async() => {
    // risk: an ended manager task can no longer receive a child result although its sibling keeps job.status running.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('live-aggregate', 'running', 'root-thread', 'root-channel', null, null, [
      task('manager', 'terminal-manager', 'manager-thread', 'completed'),
      task('manager', 'live-sibling', 'sibling-thread', 'running'),
    ]);
    const child = childJob('live-aggregate', 0, 'manager-thread', 1);
    store.add(manager, child);
    const route = await harness.delivery(store).routeAccepted(child, 1);

    expect(route).toMatchObject({ channel: 'root-channel', threadId: 'root-thread' });
    expect(route?.completion.failureReason).toContain('live-aggregate#0 (running/completed)');
    expect(store.notices[0].notice.managerStatus).toBe('completed');
  });

  it('climbs multiple terminal managers to the nearest persisted eligible ancestor', async() => {
    // risk: accepted child contracts strand or route to the wrong chat across a chain of dead managers.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const managerA = job('manager-a', 'running', 'manager-b-thread', 'channel-b', 'manager-b', 1,
      managerTasks('manager-a-thread', 'error', 2));
    const managerBTasks = [task('manager', 'b-0', 'b-0'), task('manager', 'manager-b', 'manager-b-thread', 'error')];
    const managerB = job('manager-b', 'failed', 'manager-c-thread', 'channel-c', 'manager-c', 4, managerBTasks, 'manager B failed');
    const managerCTasks = [task('manager', 'c-0', 'c-0'), task('manager', 'c-1', 'c-1'), task('manager', 'c-2', 'c-2'), task('manager', 'c-3', 'c-3'), task('manager', 'manager-c', 'manager-c-thread', 'running')];
    const managerC = job('manager-c', 'running', 'root-thread', 'root-channel', null, null, managerCTasks);
    const child = childJob('manager-a', 2, 'manager-a-thread', 2);
    store.add(managerA, managerB, managerC, child);

    const route = await harness.delivery(store).routeAccepted(child, 2);

    expect(route).toMatchObject({ channel: 'channel-c', threadId: 'manager-c-thread' });
    expect(route?.completion.results[0].output).toContain('failed manager manager-a#2');
    expect(route?.completion.results[0].output).toContain('failed manager manager-b#1');
    expect(store.notices.map(entry => entry.jobId)).toEqual(['manager-a', 'manager-b']);
  });

  it('returns false after auditing when the persisted lineage has no eligible ancestor', async() => {
    // risk: a terminal manager's stale parent thread must not become an unverified recipient.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('dead-manager', 'failed', 'missing-manager-thread', 'missing-channel', 'missing-manager', 0,
      managerTasks('dead-manager-thread'), 'manager failed');
    const child = childJob('dead-manager', 0, 'dead-manager-thread', 1);
    store.add(manager, child);
    delete child.tasks[1].returnedAt;
    delete child.tasks[1].acceptedResult;

    expect(await harness.delivery(store).deliver(child, [accepted('worker-thread')], 1)).toBe(false);
    expect(harness.inbox.pendingCount()).toBe(0);
    expect(store.notices).toHaveLength(1);
  });

  it('fails closed when the persisted parent job/task does not own the child parent thread', async() => {
    // risk: tenant/recipient isolation — a mismatched parent identity must not receive another job's result.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('actual-manager', 'failed', 'root-thread', 'root-channel', null, null, managerTasks('actual-manager-thread'));
    const child = childJob('different-manager', 0, 'actual-manager-thread', 1);
    store.add(manager, child);

    expect(await harness.delivery(store).deliverAccepted(child, 1)).toBe(false);
    expect(harness.inbox.pendingCount()).toBe(0);
    expect(store.appendAttempts).toBe(0);
  });

  it('fails closed when the persisted parent task index differs from the task owning the thread', async() => {
    // risk: task-index confusion can deliver an accepted result into another manager task in the same job.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('actual-manager', 'failed', 'root-thread', 'root-channel', null, null, managerTasks('actual-manager-thread', 'error', 2));
    const child = childJob('actual-manager', 0, 'actual-manager-thread', 1);
    store.add(manager, child);

    expect(await harness.delivery(store).deliverAccepted(child, 1)).toBe(false);
    expect(harness.inbox.pendingCount()).toBe(0);
    expect(store.appendAttempts).toBe(0);
  });

  it('keeps a healthy direct parent unchanged and lets the inbox dedupe repeated accepted delivery', async() => {
    // risk: healthy parents must not be bypassed, and retries must not create duplicate completion turns.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('healthy-manager', 'parked', 'root-thread', 'root-channel', null, null,
      [task('manager', 'manager', 'manager-thread', 'parked')]);
    const child = childJob('healthy-manager', 0, 'manager-thread', 1);
    store.add(manager, child);
    const delivery = harness.delivery(store);

    expect(await delivery.deliverAccepted(child, 1)).toBe(true);
    expect(await delivery.deliverAccepted(child, 1)).toBe(false);

    const entries = harness.inbox.take('manager-channel', 'manager-thread');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ acceptedResult: true, taskIndex: 1, results: [expect.objectContaining({ output: 'contract body: answer 42' })] });
    expect(entries[0].failureReason).toBeUndefined();
    expect(store.appendAttempts).toBe(0);
  });

  it('reports one successful result for concurrent physical inbox dedupe', async() => {
    // risk: concurrent acceptance retries must not produce two parent inbox entries.
    const harness = new CompletionHarness();
    const store = new InMemoryOrphanedChildJobStore();
    const manager = job('healthy-manager', 'parked', 'root-thread', 'root-channel', null, null,
      [task('manager', 'manager', 'manager-thread', 'parked')]);
    const child = childJob('healthy-manager', 0, 'manager-thread', 1);
    store.add(manager, child);
    const delivery = harness.delivery(store);

    const results = await Promise.all([delivery.deliverAccepted(child, 1), delivery.deliverAccepted(child, 1)]);

    expect(results.sort()).toEqual([false, true]);
    expect(harness.inbox.take('manager-channel', 'manager-thread')).toHaveLength(1);
  });
});
