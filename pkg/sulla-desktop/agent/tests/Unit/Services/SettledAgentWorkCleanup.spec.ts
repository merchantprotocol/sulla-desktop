// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { JobRuntimeRegistry } from '../../../app/Services/JobRuntimeRegistry';
import { JobStopService } from '../../../app/Services/JobStopService';
import { SettledAgentWorkCleanup } from '../../../app/Services/SettledAgentWorkCleanup';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';
import { RunActivityTracker } from '../../../services/RunActivity';
import { RunToolTracker } from '../../../services/RunToolTracker';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';

class InMemoryJobs implements AgentStateStore {
  private readonly rows = new Map<string, AgentJob>();
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.rows.set(job.jobId, structuredClone(job)) }
  async allJobs(): Promise<AgentJob[]> { return [...this.rows.values()].map(row => structuredClone(row)) }
  async job(jobId: string): Promise<AgentJob | undefined> { const row = this.rows.get(jobId); return row && structuredClone(row) }
  async jobsForList(): Promise<AgentJob[]> { return this.allJobs() }
  async insertJob(job: AgentJob): Promise<void> { this.rows.set(job.jobId, structuredClone(job)) }
  async replaceState(job: AgentJob): Promise<void> { this.rows.set(job.jobId, structuredClone(job)) }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = await this.job(jobId); return job ? [job] : [] }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { await this.replaceState(job); return true }
}

const task = (overrides: Partial<AgentJobTask> = {}): AgentJobTask =>
  ({ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', threadId: `thread-${ Math.random() }`, generation: 1, ...overrides });
const runningJob = (jobId: string, tasks: AgentJobTask[] = [task()]): AgentJob =>
  ({ jobId, status: 'running', createdAt: 1, finishedAt: null, taskCount: tasks.length, results: [], visibility: 'hidden', tasks });

function harness(jobs: AgentJob[]) {
  let now = 1_000;
  const states = new AgentStateService(new InMemoryJobs(jobs), { jobs: new Map() }, () => now);
  const runtime = new JobRuntimeRegistry();
  const stops = new JobStopService(states, runtime, { now: () => new Date(now) } as never, {} as never);
  const tools = new RunToolTracker(() => now);
  const leases: string[] = [];
  const activity = new RunActivityTracker({ acquire: key => leases.push(`+${ key }`), release: key => leases.push(`-${ key }`) }, tools, () => now, undefined, 2);
  const cleanup = new SettledAgentWorkCleanup(states, activity, runtime);
  return { states, runtime, stops, tools, activity, cleanup, leases, advance: (ms: number) => { now += ms } };
}

const finishTask = (states: AgentStateService, jobId: string, taskIndex: number, patch: Partial<AgentJobTask>) =>
  states.update(jobId, current => ({ ...current, tasks: current.tasks.map((child, index) => index === taskIndex ? { ...child, ...patch } : child) }));

describe('SettledAgentWorkCleanup', () => {
  it('still aborts a recovered runner when its last task is stopped, then frees the abort scope', async() => {
    // risk: lifecycle — freeing the scope on settlement must not swallow the stop that settled it.
    const { stops, runtime } = harness([runningJob('recovered-job')]);
    const signal = runtime.ensureAbortScope('recovered-job').taskSignal(0);

    expect(await stops.stopTask('recovered-job', 0, StopPrincipal.human(), 'owner stop')).toBe('stopped');
    expect(signal.aborted).toBe(true);
    expect(runtime.abortScopes.has('recovered-job')).toBe(false);
  });

  it('still aborts every recovered runner on a cascade stop, whose abort runs after the durable write', async() => {
    // risk: lifecycle — stopCascade looks the scope up after persisting; a dropped scope would leave the run going.
    const { stops, runtime } = harness([runningJob('cascade-job', [task(), task()])]);
    const first = runtime.ensureAbortScope('cascade-job').taskSignal(0);
    const second = runtime.ensureAbortScope('cascade-job').taskSignal(1);

    expect(await stops.stopCascade('cascade-job', StopPrincipal.human(), 'stop all')).toBe('stopped');
    expect([first.aborted, second.aborted]).toEqual([true, true]);
    expect(runtime.abortScopes.has('cascade-job')).toBe(false);
  });

  it('drops a completed job scope without aborting it and clears live run state but keeps the final action count', async() => {
    // risk: memory — per-job clocks, tool records and abort scopes pile up for every job in a long session.
    const { states, runtime, tools, activity } = harness([runningJob('done-job', [task(), task()])]);
    const siblingSignal = runtime.ensureAbortScope('done-job').taskSignal(1);
    activity.recordAction('done-job#0', 'request_start');
    activity.recordAction('done-job#0', 'tool_start', 'shell', 'call-1');
    tools.started({ activityKeys: ['done-job', 'done-job#0'] }, 'call-1', 'shell');
    activity.touch({ activityKeys: ['done-job', 'done-job#0'] });

    await finishTask(states, 'done-job', 0, { status: 'completed', returnedAt: 2_000, finishedAt: 2_000 });
    expect(activity.lastActivityAt('done-job#0')).toBeUndefined();
    expect(activity.toolInFlight('done-job#0')).toBeUndefined();
    expect(activity.actionCount('done-job#0')).toBe(2);
    // The sibling still runs: the job key and scope stay live.
    expect(activity.toolInFlight('done-job')).toEqual(expect.objectContaining({ name: 'shell' }));
    expect(runtime.abortScopes.has('done-job')).toBe(true);

    await finishTask(states, 'done-job', 1, { status: 'completed', returnedAt: 2_100, finishedAt: 2_100 });
    expect(activity.toolInFlight('done-job')).toBeUndefined();
    expect(runtime.abortScopes.has('done-job')).toBe(false);
    expect(siblingSignal.aborted).toBe(false);
  });

  it('does not touch a parked task or an open blocker that is still waiting', async() => {
    // risk: lifecycle — cleanup must react only to settlement, never treat a waiting worker as finished.
    const { states, runtime, activity } = harness([runningJob('waiting-job', [task(), task()])]);
    const signal = runtime.ensureAbortScope('waiting-job').taskSignal(0);
    activity.touch({ activityKeys: ['waiting-job#0'] });
    activity.touch({ activityKeys: ['waiting-job#1'] });

    await finishTask(states, 'waiting-job', 0, { status: 'parked' });
    await finishTask(states, 'waiting-job', 1, { status: 'blocked' });
    expect(activity.lastActivityAt('waiting-job#0')).toBeDefined();
    expect(activity.lastActivityAt('waiting-job#1')).toBeDefined();
    expect(runtime.abortScopes.has('waiting-job')).toBe(true);
    expect(signal.aborted).toBe(false);
  });

  it('keeps settled action history only for the most recent settled tasks', async() => {
    // risk: memory — action counters for every finished task grow without bound for the life of the process.
    const { activity } = harness([]);
    for (const key of ['a#0', 'b#0', 'c#0']) {
      activity.recordAction(key, 'request_start');
      activity.settle(key);
    }
    expect([activity.actionCount('a#0'), activity.actionCount('b#0'), activity.actionCount('c#0')]).toEqual([0, 1, 1]);
  });

  it('releases a begun run lease once when the run settles', () => {
    // risk: power — a settled run keeps its chat-activity lease and the Mac never sleeps.
    const { activity, leases } = harness([]);
    activity.begin('lease-job');
    activity.settle('lease-job');
    activity.settle('lease-job');
    expect(leases).toEqual(['+run:lease-job', '-run:lease-job']);
  });
});
