// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * A finished worker's result reaches its parent exactly once. Two paths can
 * settle the same task: the live spawn_agent runner (RunnerTaskSettlement) and
 * ReturnedTaskSettlement (liveness reconciler, wake-turn end, startup sweep).
 * Both go through the REAL AgentJobService.recordTaskCompletionOnce and the
 * real AgentStateService per-job mutation queue; only the durable row store
 * is in memory and delivery is recorded instead of waking a parent graph.
 */
import { PostgresConnection } from '@sulla/foundation/postgres';
import { SystemClock } from '@sulla/foundation';
import { describe, expect, it } from 'vitest';

import { AgentJobRepository } from '../../../app/Repositories/AgentJobRepository';
import { AgentJobService } from '../../../app/Services/AgentJobService';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { JobIdGenerator } from '../../../app/Services/JobIdGenerator';
import { JobRecoveryService } from '../../../app/Services/JobRecoveryService';
import { JobRuntimeRegistry } from '../../../app/Services/JobRuntimeRegistry';
import { JobStopService } from '../../../app/Services/JobStopService';
import { JobTaskLocator } from '../../../app/Services/JobTaskLocator';
import { JobWrapUpService } from '../../../app/Services/JobWrapUpService';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';
import { ReturnedTaskSettlement } from '../../../services/ReturnedTaskSettlement';
import { RunnerTaskSettlement } from '../../../services/RunnerTaskSettlement';
import type { AgentJob, AgentJobResult, AgentJobTask } from '../../../tools/agents/jobRegistry';

/** Durable agent_jobs rows in memory; every read and write yields so racing callers interleave. */
class InMemoryAgentStateStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { await Promise.resolve(); return Array.from(this.durable.values()).map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> { await Promise.resolve(); const job = this.durable.get(jobId); return job ? structuredClone(job) : undefined; }
  async jobsForList(): Promise<AgentJob[]> { return this.allJobs(); }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> { await Promise.resolve(); this.durable.set(job.jobId, structuredClone(job)); }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = this.durable.get(jobId); return job ? [structuredClone(job)] : []; }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true; }
}

const JOB_ID = 'agent-job-deliver-once';
const settlerResult: AgentJobResult = { label: 'Worker', status: 'completed', output: 'returned contract', threadId: 'worker-thread' };
const runnerResult: AgentJobResult = { label: 'Worker', status: 'completed', output: 'runner final turn', threadId: 'worker-thread' };
const acceptedResult: AgentJobResult = { label: 'Worker', status: 'completed', output: 'immutable accepted contract', threadId: 'worker-thread', contract: 'result', result: { answer: 42 } };

/** The real AgentJobService over an in-memory row store, plus both settlement paths sharing one delivery log. */
class DeliverOnceHarness {
  readonly store: InMemoryAgentStateStore;
  readonly service: AgentJobService;
  readonly delivered: { taskIndex: number; results: AgentJobResult[] }[] = [];
  readonly runner: RunnerTaskSettlement;
  readonly settler: ReturnedTaskSettlement;

  constructor(task: Partial<AgentJobTask> = {}) {
    this.store = new InMemoryAgentStateStore([{
      jobId: JOB_ID, status: 'running', createdAt: 1_000, finishedAt: null, taskCount: 1, results: [], visibility: 'hidden',
      parentChannel: 'sulla-desktop', parentThreadId: 'parent-thread',
      tasks: [{ agentId: 'opus-worker', label: 'Worker', prompt: 'work', status: 'running', startedAt: 1_000, threadId: 'worker-thread', ...task }],
    }]);
    // Nothing in the completion path may reach Postgres; a query here is a harness bug.
    const repository = new AgentJobRepository(new PostgresConnection({ query: async() => { throw new Error('unexpected Postgres query') } }));
    const runtime = new JobRuntimeRegistry();
    const recovery = new JobRecoveryService(repository);
    const clock = new SystemClock();
    const states = new AgentStateService(this.store, runtime);
    const locator = new JobTaskLocator(repository, runtime, recovery);
    const stops = new JobStopService(states, runtime, clock, locator);
    const wrapUp = new JobWrapUpService(stops, { send: async() => undefined });
    this.service = new AgentJobService(repository, runtime, recovery, clock, new JobIdGenerator(clock), locator, states, stops, wrapUp);

    const deliver = async(_job: AgentJob, results: AgentJobResult[], taskIndex: number): Promise<boolean> => {
      this.delivered.push({ taskIndex, results });
      return true;
    };
    const recordTaskCompletionOnce = (jobId: string, taskIndex: number, result: AgentJobResult) => this.service.recordTaskCompletionOnce(jobId, taskIndex, result);
    const getJob = (jobId: string) => this.service.getJob(jobId);
    this.runner = new RunnerTaskSettlement({ recordTaskCompletionOnce, getJob, deliver });
    this.settler = new ReturnedTaskSettlement({
      getJob,
      liveJobs:      () => this.store.allJobs(),
      resultFor:     () => settlerResult,
      recordTaskCompletionOnce,
      deliver,
      completeJob:   async() => undefined,
      hasLiveRunner: () => false,
    });
  }

  durableTask(): AgentJobTask { return this.store.durable.get(JOB_ID)!.tasks[0]; }
}

describe('AgentJobService.recordTaskCompletionOnce (real service, in-memory rows)', () => {
  it('records the first completion and refuses a second without overwriting it', async() => {
    // risk: data accuracy — a late second settler replaces the result the parent already received
    const harness = new DeliverOnceHarness();

    expect(await harness.service.recordTaskCompletionOnce(JOB_ID, 0, settlerResult)).toBe(true);
    expect(await harness.service.recordTaskCompletionOnce(JOB_ID, 0, runnerResult)).toBe(false);

    expect(harness.durableTask().completion).toEqual(settlerResult);
    expect(harness.durableTask().status).toBe('completed');
    expect(harness.store.durable.get(JOB_ID)!.results[0]).toEqual(settlerResult);
  });

  it('lets exactly one of two concurrent callers record inside the per-job queue', async() => {
    // risk: lifecycle — two settlers that both read "no completion" each think they won
    const harness = new DeliverOnceHarness();

    const outcomes = await Promise.all([
      harness.service.recordTaskCompletionOnce(JOB_ID, 0, settlerResult),
      harness.service.recordTaskCompletionOnce(JOB_ID, 0, runnerResult),
    ]);

    expect(outcomes).toEqual([true, false]);
    expect(harness.durableTask().completion).toEqual(settlerResult);
  });

  it('refuses a task index the job does not have', async() => {
    // risk: data accuracy — a stray index must not be reported as recorded and then delivered
    const harness = new DeliverOnceHarness();
    expect(await harness.service.recordTaskCompletionOnce(JOB_ID, 3, runnerResult)).toBe(false);
    expect(harness.durableTask().completion).toBeUndefined();
  });

  it('persists a late runner result after stop while preserving lifecycle wake ownership', async() => {
    // risk: lifecycle/data accuracy — an aborted runner may settle after stop; its result stays durable without taking a second wake slot.
    const harness = new DeliverOnceHarness();
    await harness.service.recordTaskReturn(JOB_ID, 0, { result: { answer: 42 }, acceptedResult, status: 'completed' });

    expect(await harness.service.stopJobTask(JOB_ID, 0, StopPrincipal.human(), 'requested stop')).toBe('stopped');
    expect(harness.durableTask()).toMatchObject({ status: 'stopped', parentLifecycleWakeOwner: 'lifecycle' });
    expect(harness.durableTask().parentLifecycleNotices?.[0]).not.toHaveProperty('deliverAfter');

    expect(await harness.service.recordTaskCompletionOnce(JOB_ID, 0, runnerResult)).toBe(true);

    expect(harness.durableTask()).toMatchObject({
      status: 'stopped', parentLifecycleWakeOwner: 'lifecycle', completion: acceptedResult,
    });
    expect(harness.store.durable.get(JOB_ID)?.results[0]).toEqual(acceptedResult);
  });
});

describe('a finished worker result reaches its parent exactly once', () => {
  it('preserves the accepted result while the runner remains live and after a late runner failure', async() => {
    // risk: data accuracy — provider cleanup/failure after return_result must not replace the first valid contract.
    const harness = new DeliverOnceHarness();

    await harness.service.recordTaskReturn(JOB_ID, 0, {
      result: { answer: 42 }, summary: 'winner', status: 'completed', acceptedResult,
    });
    expect(harness.durableTask()).toMatchObject({ status: 'running', acceptedResult, result: { answer: 42 } });

    await expect(harness.service.recordTaskReturn(JOB_ID, 0, {
      result: { answer: -1 }, status: 'completed', acceptedResult: { ...acceptedResult, result: { answer: -1 } },
    })).rejects.toThrow('already returned');

    const lateFailure: AgentJobResult = { ...runnerResult, status: 'error', output: 'provider failed after return_result' };
    expect(await harness.runner.settle(JOB_ID, 0, lateFailure)).toBe(true);
    expect(harness.durableTask().completion).toEqual(acceptedResult);
    expect(harness.delivered).toEqual([{ taskIndex: 0, results: [acceptedResult] }]);

    await harness.service.completeJob(JOB_ID, [lateFailure]);
    expect(harness.store.durable.get(JOB_ID)?.results[0]).toEqual(acceptedResult);
    expect(harness.durableTask().completion).toEqual(acceptedResult);
  });

  it('uses the accepted snapshot during orphan/recovery settlement rather than a reconstructed late result', async() => {
    // risk: recovery/liveness settlement must not replace or duplicate a result already offered to the parent.
    const harness = new DeliverOnceHarness({ returnedAt: 2_000, result: { answer: 42 }, acceptedResult });

    expect(await harness.settler.settle(JOB_ID, 0)).toBe(true);
    expect(await harness.runner.settle(JOB_ID, 0, runnerResult)).toBe(false);

    expect(harness.delivered).toEqual([{ taskIndex: 0, results: [acceptedResult] }]);
    expect(harness.durableTask().completion).toEqual(acceptedResult);
  });

  it('skips the runner delivery when a settler already settled the returned task', async() => {
    // risk: lifecycle — the parent receives the same worker result twice and acts on it twice (#3106 review)
    const harness = new DeliverOnceHarness({ returnedAt: 2_000, result: { ok: true } });

    expect(await harness.settler.settle(JOB_ID, 0)).toBe(true);
    expect(await harness.runner.settle(JOB_ID, 0, runnerResult)).toBe(false);

    expect(harness.delivered).toEqual([{ taskIndex: 0, results: [settlerResult] }]);
    expect(harness.durableTask().completion).toEqual(settlerResult);
  });

  it('delivers once when the settler and the runner settle at the same time', async() => {
    // risk: lifecycle — an interleaved reconciler sweep and runner finish both deliver
    const harness = new DeliverOnceHarness({ returnedAt: 2_000, result: { ok: true } });

    const [settled, ran] = await Promise.all([harness.settler.settle(JOB_ID, 0), harness.runner.settle(JOB_ID, 0, runnerResult)]);

    expect(harness.delivered).toHaveLength(1);
    expect([settled, ran].filter(Boolean)).toHaveLength(1);
    expect(harness.delivered[0].results[0]).toEqual(harness.durableTask().completion);
  });

  it('still delivers the runner result when no settler ran (control)', async() => {
    // risk: lifecycle — the compare-and-set must not swallow the normal runner delivery
    const harness = new DeliverOnceHarness();

    expect(await harness.runner.settle(JOB_ID, 0, runnerResult)).toBe(true);
    // A settler arriving afterwards finds the task settled and stays silent.
    expect(await harness.settler.settle(JOB_ID, 0)).toBe(false);

    expect(harness.delivered).toEqual([{ taskIndex: 0, results: [runnerResult] }]);
  });
});
