// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';
import { AgentLaunchCapabilityLookup } from '../../../services/AgentLaunchCapabilityLookup';
import { AgentLivenessReconciler } from '../../../app/Services/AgentLivenessReconciler';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';
import type { AgentDefinition } from '../../../database/models/AgentDefinitionModel';
import { AgentTaskActivityProjector } from '../../../app/Services/AgentTaskActivityProjector';
import { AgentJobLivenessPolicy } from '../../../services/AgentJobLivenessPolicy';

// These specs exercise the lost-transition mechanics with small lostAfterMs windows; the 10-minute
// new-job grace (added in #2143) would otherwise dominate, so they opt out of it explicitly.
const noGrace = new AgentJobLivenessPolicy(0);

class InMemoryAgentStateStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  readonly observedActivity: Array<number | null> = [];
  liveJobs?: AgentStateStore['liveJobs'];
  jobsForRoster?: AgentStateStore['jobsForRoster'];
  jobsForParentThread?: AgentStateStore['jobsForParentThread'];
  jobsForProjection?: (recentMs: number) => Promise<AgentJob[]>;
  lineageForParentThread?: (parentThreadId: string, limit?: number) => Promise<AgentJob[]>;
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { return Array.from(this.durable.values()).map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> {
    const job = this.durable.get(jobId); return job ? structuredClone(job) : undefined;
  }
  async jobsForList(limit: number, includeFinished: boolean): Promise<AgentJob[]> {
    const jobs = (await this.allJobs()).filter(job => !job.dismissedAt).sort((a, b) => b.createdAt - a.createdAt);
    return [...jobs.filter(job => ['running', 'parked'].includes(job.status)),
      ...(includeFinished ? jobs.filter(job => !['running', 'parked'].includes(job.status)).slice(0, limit) : [])];
  }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = this.durable.get(jobId); return job ? [structuredClone(job)] : []; }
  async replaceStateIfActivityUnchanged(job: AgentJob, _taskIndex: number, observedActivity: number | null): Promise<boolean> { this.observedActivity.push(observedActivity); this.durable.set(job.jobId, structuredClone(job)); return true; }
}
class EmptyTelemetry { async latest(): Promise<null> { return null; } }
const task = (overrides: Partial<AgentJobTask> = {}): AgentJobTask => ({ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', startedAt: 1_000, ...overrides });
const job = (jobId: string, tasks: AgentJobTask[], overrides: Partial<AgentJob> = {}): AgentJob => ({ jobId, status: 'running', createdAt: 1_000, finishedAt: null, taskCount: tasks.length, results: [], tasks, visibility: 'hidden', ...overrides });

function harness(jobs: AgentJob[], now = 10_000) {
  const store = new InMemoryAgentStateStore(jobs); const cache = { jobs: new Map<string, AgentJob>() };
  const states = new AgentStateService(store, cache, () => now);
  return { store, cache, states };
}

describe('authoritative live agent state', () => {
  it('reuses an unchanged liveness poll and refreshes after the existing write event', async() => {
    // risk: the 30-second liveness sweep repeatedly hydrates unchanged live task/results JSON.
    const original = job('cached-live', [task({ threadId: 'cached-live-thread' })]);
    const { states, store } = harness([original]);
    const liveRead = vi.fn(async() => [...store.durable.values()].map(candidate => structuredClone(candidate)));
    store.liveJobs = liveRead;
    const unboundedRead = vi.spyOn(store, 'allJobs').mockRejectedValue(new Error('unfiltered job reads are forbidden'));

    const first = await states.jobsBeforeReady();
    first[0].tasks[0].status = 'stopped';
    expect((await states.jobsBeforeReady())[0].tasks[0].status).toBe('running');
    expect(liveRead).toHaveBeenCalledTimes(1);
    expect(unboundedRead).not.toHaveBeenCalled();

    await states.transition(original.jobId, 0, { status: 'parked' });
    expect((await states.refreshLive())[0].tasks[0].status).toBe('parked');
    expect(liveRead).toHaveBeenCalledTimes(2);
  });

  it('reuses an unchanged list poll and refreshes it after the existing write event', async() => {
    // risk: the three-second agents rail re-reads agent_jobs despite no durable job change.
    const original = job('cached-list', [task({ threadId: 'cached-list-thread' })]);
    const { states, store } = harness([original]);
    const boundedRead = vi.spyOn(store, 'jobsForList').mockImplementation(async() =>
      [...store.durable.values()].map(candidate => structuredClone(candidate)));
    const unboundedRead = vi.spyOn(store, 'allJobs').mockRejectedValue(new Error('unfiltered job reads are forbidden'));

    const first = await states.list(25, true);
    first[0].tasks[0].status = 'stopped';
    expect((await states.list(25, true))[0].tasks[0].status).toBe('running');
    expect(boundedRead).toHaveBeenCalledTimes(1);
    expect(unboundedRead).not.toHaveBeenCalled();

    await states.transition(original.jobId, 0, { status: 'parked' });
    expect((await states.list(25, true))[0].tasks[0].status).toBe('parked');
    expect(boundedRead).toHaveBeenCalledTimes(2);
  });

  it('reuses an unchanged projection poll and refreshes after a durable job write', async() => {
    // risk: projection/liveness polls repeatedly hydrate the same recent/live rows.
    const original = job('cached-projection', [task({ threadId: 'cached-projection-thread' })]);
    const { states, store } = harness([original]);
    const boundedRead = vi.fn(async() => [...store.durable.values()].map(candidate => structuredClone(candidate)));
    store.jobsForProjection = boundedRead;
    const unboundedRead = vi.spyOn(store, 'allJobs').mockRejectedValue(new Error('unfiltered job reads are forbidden'));

    await states.jobsForProjection(120_000);
    await states.jobsForProjection(120_000);
    expect(boundedRead).toHaveBeenCalledTimes(1);
    expect(unboundedRead).not.toHaveBeenCalled();

    await states.transition(original.jobId, 0, { status: 'parked' });
    await states.jobsForProjection(120_000);
    expect(boundedRead).toHaveBeenCalledTimes(2);
  });

  it('bounds projection snapshot age when a durable writer bypasses the state service', async() => {
    // risk: a writer outside AgentStateService can leave the displayed job state stale forever.
    const original = job('fallback-projection', [task({ threadId: 'fallback-projection-thread' })]);
    const store = new InMemoryAgentStateStore([original]);
    let now = 10_000;
    const states = new AgentStateService(store, { jobs: new Map() }, () => now);
    const boundedRead = vi.fn(async() => Array.from(store.durable.values()).map(candidate => structuredClone(candidate)));
    store.jobsForProjection = boundedRead;

    await states.jobsForProjection(120_000);
    const externallyChanged = structuredClone(store.durable.get(original.jobId)!);
    externallyChanged.tasks[0].status = 'parked';
    externallyChanged.status = 'parked';
    store.durable.set(original.jobId, externallyChanged);

    now += 30_001;
    expect((await states.jobsForProjection(120_000))[0].tasks[0].status).toBe('parked');
    expect(boundedRead).toHaveBeenCalledTimes(2);
  });

  it('keeps projection cache valid after a presentation-only notification', async() => {
    // risk: transient model/activity updates accidentally invalidate the durable jobs query.
    const original = job('presentation-cache', [task({ threadId: 'presentation-cache-thread' })]);
    const { states, store } = harness([original]);
    const boundedRead = vi.fn(async() => [...store.durable.values()].map(candidate => structuredClone(candidate)));
    store.jobsForProjection = boundedRead;

    await states.jobsForProjection(120_000);
    const before = states.version;
    states.notifyPresentationChange();
    expect(states.version).toBeGreaterThan(before);
    await states.jobsForProjection(120_000);
    expect(boundedRead).toHaveBeenCalledTimes(1);

    states.touch();
    await states.jobsForProjection(120_000);
    expect(boundedRead).toHaveBeenCalledTimes(2);
  });

  it('starts a terminal cache window after the durable read finishes', async() => {
    // risk: a terminal row expiring during a slow read causes repeated immediate projection misses.
    let now = 1_099;
    const recent = job('crossing-projection', [task({ status: 'completed', finishedAt: 1_000 })], {
      status: 'completed', finishedAt: 1_000,
    });
    const store = new InMemoryAgentStateStore([recent]);
    const states = new AgentStateService(store, { jobs: new Map() }, () => now);
    let release!: (jobs: AgentJob[]) => void;
    const boundedRead = vi.fn()
      .mockImplementationOnce(() => new Promise<AgentJob[]>(resolve => { release = resolve }))
      .mockResolvedValue([structuredClone(recent)]);
    store.jobsForProjection = boundedRead;

    const first = states.jobsForProjection(100);
    expect(boundedRead).toHaveBeenCalledTimes(1);
    now = 1_101;
    release([structuredClone(recent)]);
    await first;
    await states.jobsForProjection(100);
    expect(boundedRead).toHaveBeenCalledTimes(1);
  });

  it('expires a recent terminal projection at the end of its display window', async() => {
    // risk: completed rows can linger past the UI's recent-results window when no write follows.
    let now = 1_000_000;
    const recent = job('expiring-projection', [task({ status: 'completed', finishedAt: 400_001 })], {
      status: 'completed', finishedAt: 400_001,
    });
    const store = new InMemoryAgentStateStore([recent]);
    const states = new AgentStateService(store, { jobs: new Map() }, () => now);
    let visible = true;
    const boundedRead = vi.fn(async() => visible ? [structuredClone(recent)] : []);
    store.jobsForProjection = boundedRead;

    expect(await states.jobsForProjection(600_000)).toHaveLength(1);
    visible = false;
    now += 1;
    expect(await states.jobsForProjection(600_000)).toEqual([]);
    expect(boundedRead).toHaveBeenCalledTimes(2);
  });

  it('keeps old stranded-manager children in a cached live-family projection', async() => {
    // risk: a long-finished child must remain visible under its live manager without defeating caching.
    const manager = job('stranded-manager', [task({ threadId: 'stranded-manager-thread' })], { createdAt: 900_000 });
    const child = job('stranded-child', [task({ status: 'completed', threadId: 'stranded-child-thread', finishedAt: 100_000 })], {
      status: 'completed', createdAt: 100_000, finishedAt: 100_000,
      parentJobId: manager.jobId, parentTaskIndex: 0,
    });
    const store = new InMemoryAgentStateStore([manager, child]);
    const states = new AgentStateService(store, { jobs: new Map() }, () => 1_000_000);
    const boundedRead = vi.fn(async() => [structuredClone(manager), structuredClone(child)]);
    store.jobsForProjection = boundedRead;

    const first = await states.jobsForProjection(600_000, { liveChildren: true });
    const second = await states.jobsForProjection(600_000, { liveChildren: true });
    expect(first.map(candidate => candidate.jobId)).toEqual([manager.jobId, child.jobId]);
    expect(second.map(candidate => candidate.jobId)).toEqual([manager.jobId, child.jobId]);
    expect(boundedRead).toHaveBeenCalledTimes(1);
  });

  it('coalesces same-version projection reads and drops stale reads across consecutive durable writes', async() => {
    // risk: racing read completions can overwrite fresh state or retry forever under continuous writes.
    const original = job('racing-projection', [task({ threadId: 'racing-projection-thread' })]);
    const { states, store } = harness([original]);
    let releaseFirst!: (jobs: AgentJob[]) => void;
    let releaseSecond!: (jobs: AgentJob[]) => void;
    const firstRead = new Promise<AgentJob[]>(resolve => { releaseFirst = resolve });
    const secondRead = new Promise<AgentJob[]>(resolve => { releaseSecond = resolve });
    let calls = 0;
    const boundedRead = vi.fn(async() => {
      calls += 1;
      if (calls === 1) return firstRead;
      if (calls === 2) return secondRead;
      return Array.from(store.durable.values()).map(candidate => structuredClone(candidate));
    });
    store.jobsForProjection = boundedRead;

    const initial = states.jobsForProjection(120_000);
    await Promise.resolve();
    const sameVersion = states.jobsForProjection(120_000);
    expect(boundedRead).toHaveBeenCalledTimes(1);

    await states.transition(original.jobId, 0, { status: 'parked' });
    const staleVersion = states.jobsForProjection(120_000);
    const parked = structuredClone(store.durable.get(original.jobId)!);
    await states.transition(original.jobId, 0, { status: 'completed', finishedAt: 9_000 });
    expect((await states.jobsForProjection(120_000))[0].tasks[0].status).toBe('completed');

    releaseSecond([parked]);
    expect((await staleVersion)[0].tasks[0].status).toBe('parked');
    releaseFirst([structuredClone(original)]);

    expect((await initial)[0].tasks[0].status).toBe('running');
    expect((await sameVersion)[0].tasks[0].status).toBe('running');
    expect((await states.jobsForProjection(120_000))[0].tasks[0].status).toBe('completed');
    expect(boundedRead).toHaveBeenCalledTimes(3);
  });

  it('reuses the compact live roster read without hiding dismissed active work', async() => {
    // risk: repeated per-turn ownership reads hit Postgres or omit dismissed jobs that are still running.
    const original = job('dismissed-roster', [task({ threadId: 'dismissed-roster-thread', dismissed: true })], { dismissedAt: 9_000 });
    const { states, store } = harness([original]);
    const boundedRead = vi.fn(async() => [...store.durable.values()].map(candidate => structuredClone(candidate)));
    store.jobsForRoster = boundedRead;
    const unboundedRead = vi.spyOn(store, 'allJobs').mockRejectedValue(new Error('unfiltered job reads are forbidden'));
    const listRead = vi.spyOn(store, 'jobsForList').mockRejectedValue(new Error('dismiss-filtered list reads are forbidden'));

    expect((await states.jobsForRoster())[0]).toMatchObject({ jobId: 'dismissed-roster', dismissedAt: 9_000 });
    await states.jobsForRoster();
    expect(boundedRead).toHaveBeenCalledTimes(1);
    expect(unboundedRead).not.toHaveBeenCalled();
    expect(listRead).not.toHaveBeenCalled();

    await states.transition(original.jobId, 0, { status: 'parked' });
    expect((await states.jobsForRoster())[0].tasks[0].status).toBe('parked');
    expect(boundedRead).toHaveBeenCalledTimes(2);
  });

  it('requests bounded result details for descendant readers that present unprocessed contracts', async() => {
    // risk: the sub-agent directory/check_agent_jobs path drops undelivered results while bounding history reads.
    const { states, store } = harness([]);
    const lineageRead = vi.fn(async(_parentThreadId: string, _limit?: number, _includeReports?: boolean) => []);
    store.lineageForParentThread = lineageRead;

    await states.descendants('results-root', { includeReports: true });

    expect(lineageRead).toHaveBeenCalledWith('results-root', 100, true);
  });

  it('uses full task records rather than compact list rows during restart recovery', async() => {
    const original = job('recover-full', [task({ threadId: 'recover-thread' })]);
    const { states, store } = harness([original]);
    vi.spyOn(store, 'jobsForList').mockResolvedValue([{ ...original, tasks: [] }]);
    const result = await states.claimInterruptedJobs();
    expect(result.resumable).toHaveLength(1);
    expect(result.resumable[0].tasks[0].threadId).toBe('recover-thread');
  });
  it('does not spend the restart budget while a live owner or decision makes a job ineligible', async() => {
    const { states, store } = harness([job('still-owned', [task({ threadId: 'one' })])]);
    expect((await states.claimInterruptedJob('still-owned', 2, () => Promise.resolve(false))).resumable).toEqual([]);
    expect(store.durable.get('still-owned')?.restartResumeCount).toBeUndefined();
  });

  it('returns an empty snapshot when indexed history has no candidates', async() => {
    // risk: empty-account state throws or fabricates an agent row
    const { states, store } = harness([]);
    store.jobsForProjection = async() => [];
    expect(await states.jobsForProjection(120_000)).toEqual([]);
    expect((await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000).snapshot()).rows).toEqual([]);
  });

  it('projects delegation capability from live agent definitions into each task row', async() => {
    // risk: misleading agent role — manager styling must come from live can_call capability, not model identity.
    const manager = job('manager', [task({ agentId: 'coding-manager-sol', label: 'Build feature', threadId: 'manager-thread' })]);
    const worker = job('worker', [task({ agentId: 'opus-worker', label: 'Implement feature', threadId: 'worker-thread' })]);
    const { states, store } = harness([manager, worker]);
    store.jobsForProjection = async() => [manager, worker];
    const definitions = {
      list: async() => [
        { slug: 'coding-manager-sol', can_call: ['*'] } as unknown as AgentDefinition,
        { slug: 'opus-worker', can_call: [] } as unknown as AgentDefinition,
      ],
    };
    const capabilityReader = new AgentLaunchCapabilityLookup(definitions, () => 10_000);
    const projector = new AgentStateProjector(
      states, new EmptyTelemetry(), () => 10_000, {}, undefined, undefined, 0, capabilityReader,
    );

    const rows = (await projector.snapshot()).rows;
    expect(rows.find(row => row.agentId === 'coding-manager-sol')?.canLaunchAgents).toBe(true);
    expect(rows.find(row => row.agentId === 'opus-worker')?.canLaunchAgents).toBe(false);
  });

  it('uses point reads for mutation and on-demand job lookup without loading history', async() => {
    const { states, store, cache } = harness([job('worker', [task()])]);
    const history = vi.spyOn(store, 'allJobs');
    const point = vi.spyOn(store, 'job');
    await states.transition('worker', 0, { status: 'parked' });
    expect((await states.job('worker'))?.tasks[0].status).toBe('parked');
    cache.jobs.clear();
    expect((await states.jobForWrite('worker'))?.jobId).toBe('worker');
    expect(point).toHaveBeenCalledTimes(3);
    expect(history).not.toHaveBeenCalled();
  });

  it('reads only the live working set on the reconciliation and live-refresh paths', async() => {
    // risk: every poll parses the whole agent_jobs table (3.9k rows, ~35 MB jsonb, ~20 s)
    const live = job('live', [task()]);
    const old = job('old', [task({ status: 'completed' })], { status: 'completed', finishedAt: 2_000 });
    const { states, store, cache } = harness([live, old]);
    cache.jobs.set('old', structuredClone(old));
    store.liveJobs = vi.fn(async() => [structuredClone(live)]);
    const history = vi.spyOn(store, 'allJobs');
    expect((await states.jobsBeforeReady()).map(item => item.jobId)).toEqual(['live']);
    expect((await states.refreshLive()).map(item => item.jobId)).toEqual(['live']);
    expect(history).not.toHaveBeenCalled();
    // A live read must not evict terminal jobs it never looked at.
    expect(cache.jobs.has('old')).toBe(true);
    // A cached job that is no longer live in the database is dropped.
    cache.jobs.set('gone', job('gone', [task()]));
    await states.refreshLive();
    expect(cache.jobs.has('gone')).toBe(false);
  });

  it('falls back to a full read only when the store has no live read', async() => {
    const { states, store } = harness([job('a', [task()])]);
    const history = vi.spyOn(store, 'allJobs');
    expect((await states.jobsBeforeReady()).map(item => item.jobId)).toEqual(['a']);
    expect(history).toHaveBeenCalledTimes(1);
  });

  it('resolves jobs for one parent thread through the indexed store read', async() => {
    const { states, store } = harness([job('a', [task()], { parentThreadId: 'p' }), job('b', [task()], { parentThreadId: 'q' })]);
    store.jobsForParentThread = vi.fn(async(thread: string) => (await store.allJobs()).filter(item => item.parentThreadId === thread));
    const history = vi.spyOn(store, 'allJobs');
    expect((await states.jobsForParentThread('p')).map(item => item.jobId)).toEqual(['a']);
    expect(store.jobsForParentThread).toHaveBeenCalledWith('p');
    expect(history).toHaveBeenCalledTimes(1); // only the fake's own filter, not a service-level refresh
  });

  it('shares an outstanding history refresh and permits another after it settles', async() => {
    const { states, store } = harness([job('worker', [task()])]);
    const durable = await store.allJobs();
    let release!: (jobs: AgentJob[]) => void;
    const read = vi.spyOn(store, 'allJobs').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = states.jobsBeforeReady();
    const second = states.jobsBeforeReady();
    expect(read).toHaveBeenCalledTimes(1);
    release(durable);
    expect(await first).toEqual(await second);
    await states.jobsBeforeReady();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('clears a failed refresh so the next read can recover', async() => {
    const { states, store } = harness([]);
    vi.spyOn(store, 'allJobs').mockRejectedValueOnce(new Error('temporary database failure'));
    await expect(states.jobsBeforeReady()).rejects.toThrow('temporary database failure');
    expect(await states.jobsBeforeReady()).toEqual([]);
  });

  it('returns compact bounded lists without caching or persisting partial jobs', async() => {
    const original = job('worker', [task({ prompt: 'keep this complete prompt' })]);
    const { states, store, cache } = harness([original]);
    cache.jobs.set(original.jobId, original);
    const compact = job('worker', [task({ status: 'error', completion: { status: 'completed' } as never })]);
    const read = vi.spyOn(store, 'jobsForList').mockResolvedValue([compact]);
    const history = vi.spyOn(store, 'allJobs');
    const write = vi.spyOn(store, 'replaceState');
    expect((await states.list(500))[0].status).toBe('completed');
    expect(read).toHaveBeenCalledWith(100, true);
    expect(cache.jobs.get('worker')?.tasks[0].prompt).toBe('keep this complete prompt');
    expect(history).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('filters derived terminal compact rows from active-only lists and bounds newest history', async() => {
    const { states, store } = harness([]);
    const stale = job('stale-running', [task({ status: 'stopped' })], { createdAt: 3 });
    const live = job('live', [task()], { createdAt: 1 });
    const older = job('old', [], { status: 'completed', createdAt: 2 });
    const read = vi.spyOn(store, 'jobsForList').mockResolvedValue([older, live, stale]);
    expect((await states.list(1, false)).map(job => job.jobId)).toEqual(['live']);
    expect(read).toHaveBeenLastCalledWith(1, false);
    expect((await states.list(1, true)).map(job => job.jobId)).toEqual(['stale-running', 'live']);
    await states.list(Number.NaN);
    expect(read).toHaveBeenLastCalledWith(25, true);
    await states.list(2.9);
    expect(read).toHaveBeenLastCalledWith(2, true);
  });

  it('reuses one bounded lineage read across rapid refreshes for the same chat', async() => {
    // risk: repeated subagent rail reads amplify Postgres work across open chats
    const { store } = harness([job('worker', [task({ threadId: 'worker-thread' })], { parentThreadId: 'parent-thread' })]);
    let now = 10_000;
    const lineage = vi.fn(async() => store.allJobs());
    store.lineageForParentThread = lineage;
    const cachedStates = new AgentStateService(store, { jobs: new Map() }, () => now);
    const first = await cachedStates.descendants('parent-thread');
    const second = await cachedStates.descendants('parent-thread');
    expect(second).toEqual(first);
    expect(lineage).toHaveBeenCalledTimes(1);
    now += 6_001;
    await cachedStates.descendants('parent-thread');
    expect(lineage).toHaveBeenCalledTimes(2);
  });

  it('bounds settled cache history while keeping active work in the hot cache', async() => {
    const finished = Array.from({ length: 105 }, (_, index) => job(`done-${ index }`, [], { status: 'completed', createdAt: index }));
    const parked = job('parked', [task({ status: 'parked' })], { status: 'parked' });
    const { states, cache } = harness([]);
    for (const candidate of [...finished, parked, job('live', [task()])]) await states.create(candidate);
    expect(cache.jobs.size).toBe(102);
    expect(cache.jobs.has('done-0')).toBe(false);
    expect(cache.jobs.has('parked')).toBe(true);
    expect(cache.jobs.has('live')).toBe(true);
    expect((await states.job('done-0'))?.status).toBe('completed');
  });

  it('shares slow liveness reconciliation instead of retaining another history per tick', async() => {
    const { states } = harness([job('worker', [task()])]);
    let release!: (live: boolean) => void;
    const container = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container, lastCheckin: async() => null },
      new AgentTaskActivityProjector({ lastActivityAt: () => undefined }));
    const first = reconciler.reconcile();
    const second = reconciler.reconcile();
    expect(first).toBe(second);
    await vi.waitFor(() => expect(container).toHaveBeenCalledTimes(1));
    release(true);
    expect(await first).toBe(0);
  });

  it('reconciles a stale running task to lost in durable and memory state and disables actions', async() => {
    // risk: stale job remains actionable after a desktop restart
    const { store, cache, states } = harness([job('stale', [task()])], 500_000);
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, new AgentTaskActivityProjector({ lastActivityAt: () => undefined }), () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(1);
    expect(cache.jobs.get('stale')?.status).toBe('failed');
    expect(store.durable.get('stale')?.tasks[0].status).toBe('error');
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 500_000).snapshot();
    expect(snapshot.rows[0]).toMatchObject({ state: 'lost', canMessage: false, canStop: false });
  });

  it('projects a grandchild under its manager with the root chat and depth one', async() => {
    // risk: orchestrator drawer omits workers launched by a manager
    const manager = job('manager', [task({ agentId: 'manager', threadId: 'manager-thread' })], { parentThreadId: 'root-chat' });
    const worker = job('child', [task({ threadId: 'worker-thread' })], { parentThreadId: 'manager-thread', parentJobId: 'manager', parentTaskIndex: 0 });
    const { states } = harness([manager, worker]);
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000).snapshot();
    expect(snapshot.rows.find(row => row.jobId === 'child')).toMatchObject({ parentJobId: 'manager', parentTaskIndex: 0, rootThreadId: 'root-chat', depth: 1 });
  });

  it('loads projection check-ins once and counts live children in linear time', async() => {
    // risk: large live-agent graphs trigger per-task database reads and quadratic child scans
    const manager = job('batch-manager', [task({ threadId: 'batch-manager-thread' })]);
    const childA = job('batch-child-a', [task()], { parentThreadId: 'batch-manager-thread', parentJobId: 'batch-manager', parentTaskIndex: 0 });
    const childB = job('batch-child-b', [task()], { parentThreadId: 'batch-manager-thread', parentJobId: 'batch-manager', parentTaskIndex: 0 });
    const { states, store } = harness([manager, childA, childB]);
    store.jobsForProjection = async() => [manager, childA, childB];
    const telemetry = {
      latest: vi.fn(async() => null),
      latestForJobs: vi.fn(async() => ({ 'batch-manager': { 0: { createdAt: 1_500, summary: 'batch', blockers: [] } } })),
    };
    const snapshot = await new AgentStateProjector(states, telemetry, () => 10_000).snapshot();
    expect(telemetry.latestForJobs).toHaveBeenCalledTimes(1);
    expect(telemetry.latest).not.toHaveBeenCalled();
    expect(snapshot.rows.find(row => row.jobId === 'batch-manager')?.waitingOnChildren).toBe(2);
    expect(snapshot.rows.find(row => row.jobId === 'batch-manager')?.lastCheckinSummary).toBe('batch');
  });

  it('keeps old lineage rows without serially enriching their expired check-ins', async() => {
    // risk: old stranded family rows add one telemetry query apiece or disappear from child ancestry.
    const manager = job('expired-lineage-manager', [task({ status: 'completed', threadId: 'expired-manager-thread', finishedAt: 100 })], {
      status: 'completed', parentThreadId: 'root-chat', finishedAt: 100,
    });
    const child = job('stranded-live-child', [task({ threadId: 'stranded-live-thread' })], {
      parentJobId: manager.jobId, parentTaskIndex: 0, parentThreadId: 'expired-manager-thread',
    });
    const { states, store } = harness([manager, child]);
    store.jobsForProjection = async() => [structuredClone(manager), structuredClone(child)];
    const telemetry = { latest: vi.fn(async() => null) };
    const snapshot = await new AgentStateProjector(states, telemetry, () => 10_000, { terminalTtlMs: 100 }).snapshot();

    expect(telemetry.latest.mock.calls).toEqual([['stranded-live-child', 0]]);
    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]).toMatchObject({ jobId: child.jobId, rootThreadId: 'root-chat', depth: 1 });
  });

  it('keeps every task in a still-live multi-task job despite an expired terminal sibling', async() => {
    // risk: an older finished sibling disappears while its multi-task job is still active.
    const mixed = job('mixed-task-job', [
      task({ status: 'completed', finishedAt: 100, threadId: 'finished-thread' }),
      task({ status: 'running', threadId: 'live-thread' }),
    ], { status: 'running', parentThreadId: 'reused-chat' });
    const { states, store } = harness([mixed], 100_000);
    store.jobsForProjection = async() => [structuredClone(mixed)];
    const telemetry = { latest: vi.fn(async() => null) };

    const snapshot = await new AgentStateProjector(states, telemetry, () => 100_000, { terminalTtlMs: 100 }).snapshot();

    expect(snapshot.rows.map(row => row.taskIndex)).toEqual([0, 1]);
    expect(snapshot.rows.map(row => row.parentThreadId)).toEqual(['reused-chat', 'reused-chat']);
    expect(telemetry.latest.mock.calls).toEqual([['mixed-task-job', 0], ['mixed-task-job', 1]]);
  });

  it('keeps recently finished agents for 30 minutes by default and caps the terminal snapshot', async() => {
    // risk: completed agents vanish from charts at the old two-minute cutoff or bloat the snapshot.
    const jobs = Array.from({ length: 110 }, (_, index) => {
      const finishedAt = 10_000 - index;
      return job(`terminal-${index}`, [task({ status: 'completed', finishedAt })], {
        status: 'completed', finishedAt, parentThreadId: 'root-chat',
      });
    });
    const { states, store } = harness(jobs, 190_000);
    store.jobsForProjection = async() => jobs.map(candidate => structuredClone(candidate));

    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 190_000).snapshot();

    expect(snapshot.rows).toHaveLength(100);
    expect(snapshot.rows[0].jobId).toBe('terminal-0');
    expect(snapshot.rows.some(row => row.jobId === 'terminal-109')).toBe(false);
  });

  it('filters a terminal row against the clock after telemetry enrichment completes', async() => {
    // risk: a completed agent remains visible after its recent-results window while telemetry is slow.
    let now = 999;
    const expiredSoon = job('enrichment-cutoff', [task({ status: 'completed', finishedAt: 900 })], {
      status: 'completed', finishedAt: 900,
    });
    const { states, store } = harness([expiredSoon], now);
    store.jobsForProjection = async() => [structuredClone(expiredSoon)];
    let release!: (rows: Record<string, Record<number, null>>) => void;
    const latestForJobs = vi.fn(() => new Promise<Record<string, Record<number, null>>>(resolve => { release = resolve }));
    const projector = new AgentStateProjector(states, { latest: async() => null, latestForJobs }, () => now, { terminalTtlMs: 100 });

    const pending = projector.snapshot();
    await vi.waitFor(() => expect(latestForJobs).toHaveBeenCalledOnce());
    now = 1_001;
    release({});

    await expect(pending).resolves.toMatchObject({ rows: [] });
  });

  it('preserves parent action permissions and leaves expired terminal rows out of the visible snapshot', async() => {
    // risk: relationship hydration must not weaken or misstate stop/message eligibility
    const manager = job('permission-manager', [task({ status: 'parked', threadId: 'permission-manager-thread', finishedAt: undefined })], { status: 'parked' });
    const child = job('permission-child', [task({ status: 'running', threadId: 'permission-child-thread' })], {
      parentThreadId: 'permission-manager-thread', parentJobId: 'permission-manager', parentTaskIndex: 0,
    });
    const expired = job('permission-expired', [task({ status: 'completed', threadId: 'permission-expired-thread', finishedAt: 1 })], {
      status: 'completed', finishedAt: 1,
    });
    const { states, store } = harness([manager, child, expired], 10_000);
    store.jobsForProjection = async() => [manager, child, expired];
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000, { terminalTtlMs: 100 }).snapshot();
    expect(snapshot.rows.map(row => row.jobId)).toEqual(['permission-manager', 'permission-child']);
    expect(snapshot.rows.find(row => row.jobId === 'permission-manager')).toMatchObject({ canMessage: true, canStop: true });
    const childRow = snapshot.rows.find(row => row.jobId === 'permission-child')!;
    expect(childRow).toMatchObject({
      parentJobId: 'permission-manager', parentTaskIndex: 0, canMessage: true, canStop: true,
      rootThreadId: 'permission-manager-thread', depth: 1, threadId: 'permission-child-thread',
      agentId: 'worker', label: 'Worker', visibility: 'hidden', state: 'working', stateReason: null,
      killedByHuman: false, waitingOnChildren: 0, startedAt: new Date(1_000).toISOString(), endedAt: null,
      lastActivityAt: new Date(1_000).toISOString(), lastCheckinAt: null, lastCheckinSummary: null, canOpen: true,
    });
    expect(childRow).not.toHaveProperty('results');
  });

  it('shows a parked manager working for its wake turn then parked with live children', async() => {
    // risk: a woken manager disappears or lies parked while executing
    const manager = job('manager', [task({ agentId: 'manager', threadId: 'manager-thread', status: 'parked' })], { status: 'parked', parentThreadId: 'root-chat', waitingOnChildren: 1 });
    const child = job('child', [task({ threadId: 'child-thread' })], { parentThreadId: 'manager-thread' });
    const { states } = harness([manager, child]); const projector = new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000);
    await states.transition('manager', 0, { status: 'running' }, { status: 'running', waitingOnChildren: 0 });
    expect((await projector.snapshot()).rows.find(row => row.jobId === 'manager')?.state).toBe('working');
    await states.transition('manager', 0, { status: 'parked' }, { status: 'parked', waitingOnChildren: 1 });
    expect((await projector.snapshot()).rows.find(row => row.jobId === 'manager')).toMatchObject({ state: 'parked', waitingOnChildren: 1 });
  });


  it('derives a failed job summary from an error task and repairs the durable rollup', async() => {
    // risk: job and task status contradictions lie in every fleet view
    const contradictory = job('contradiction', [task({ status: 'error', summary: 'failed child' })]);
    const { store, states } = harness([contradictory]);
    const [derived] = await states.refreshLive();
    expect(derived.status).toBe('failed');
    expect(store.durable.get('contradiction')?.status).toBe('failed');
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000).snapshot();
    expect(snapshot.rows[0]).toMatchObject({ state: 'failed', canMessage: false, canStop: false });
  });

  it('keeps a terminal error result failed while tolerating a stale error task with a completed result', async() => {
    // risk: result payload persistence races can either hide a real worker failure or fail a completed worker
    const failedResult = { label: 'Worker', status: 'error' as const, output: 'missing contract', threadId: 'failed-thread' };
    const completedResult = { label: 'Worker', status: 'completed' as const, output: 'done', threadId: 'completed-thread' };
    const failed = job('failed-result', [task({ status: 'error', completion: failedResult })]);
    const completed = job('completed-result', [task({ status: 'error', completion: completedResult })]);
    const { states, store } = harness([failed, completed]);
    const derived = await states.refreshLive();
    expect(derived.find(candidate => candidate.jobId === 'failed-result')?.status).toBe('failed');
    expect(derived.find(candidate => candidate.jobId === 'completed-result')?.status).toBe('completed');
    store.jobsForProjection = async() => [completed];
    const [compactCompleted] = await states.jobsForProjection(120_000);
    expect(compactCompleted.status).toBe('completed');
    const rows = (await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000).snapshot()).rows;
    expect(rows.find(row => row.jobId === 'completed-result'))
      .toMatchObject({ state: 'done', canMessage: false, canStop: false });
  });

  it('shows an inactive task as quiet before the longer lost threshold', async() => {
    // risk: an hour-silent task is presented as actively working
    const { states } = harness([job('quiet', [task({ startedAt: 1_000 })])]);
    // Watching since before the task started, so its silence is real.
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000, { quietAfterMs: 5_000 }, undefined, undefined, 0).snapshot();
    expect(snapshot.rows[0]).toMatchObject({ state: 'quiet', canMessage: true, canStop: true, runtimeAlive: null });
  });

  // risk: model accuracy — requested defaults must not hide the model the provider reports it ran
  it('shows requested effort until the selected runtime service reports its setting', async() => {
    const { AgentModelStatusRegistry } = await import('../../../services/AgentModelStatusRegistry');
    const { states } = harness([job('effort-display', [task({ threadId: 'effort-display-thread', taskId: 'explicit-project-task', model: 'gpt-6-luna', provider: 'codex', effort: 'max' })])]);
    const projector = new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000);
    expect((await projector.snapshot()).rows[0].taskId).toBe('explicit-project-task');
    expect((await projector.snapshot()).rows[0].modelStatus).toMatchObject({ model: 'gpt-6-luna', effort: 'max', source: 'requested' });
    AgentModelStatusRegistry.record('effort-display-thread', { model: 'gpt-6-luna', provider: 'codex', effort: 'max', source: 'resolved' });
    expect((await projector.snapshot()).rows[0].modelStatus).toMatchObject({ model: 'gpt-6-luna', effort: 'max', source: 'resolved' });
    AgentModelStatusRegistry.recordResponse('effort-display-thread', [{
      model: 'gpt-6.2-sol', provider: 'codex', effort: 'high', source: 'resolved', modelEvidence: 'provider',
    }]);
    expect((await projector.snapshot()).rows[0].modelStatus).toMatchObject({
      model: 'gpt-6.2-sol', effort: 'high', source: 'resolved', modelEvidence: 'provider',
    });
  });

  it('does not count the time before a restart as silence', async() => {
    const { states } = harness([job('resumed', [task({ startedAt: 1_000 })])]);
    const justStarted = new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000, { quietAfterMs: 5_000 }, undefined, undefined, 8_000);
    expect((await justStarted.snapshot()).rows[0].state).toBe('working');
    const later = new AgentStateProjector(states, new EmptyTelemetry(), () => 14_000, { quietAfterMs: 5_000 }, undefined, undefined, 8_000);
    expect((await later.snapshot()).rows[0].state).toBe('quiet');
  });

  // risk: a quiet agent whose container is still running read as stopped
  it('says whether a quiet container agent is still running', async() => {
    const { states } = harness([job('quiet', [task({ startedAt: 1_000, threadId: 't-quiet' })])]);
    const runtime = { alive: (thread: string | undefined | null) => thread === 't-quiet' };
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000, { quietAfterMs: 5_000 }, undefined, runtime, 0).snapshot();
    expect(snapshot.rows[0]).toMatchObject({ state: 'quiet', runtimeAlive: true });
  });

  it('keeps snapshot state working when task-scoped model activity is fresh but its check-in is old', async() => {
    // risk: Live Agents snapshot disagrees with fleet/check_agent_jobs during a long model or tool call
    const active = job('active', [task({ startedAt: 100_000 })]);
    const { states } = harness([active]);
    const activity = new AgentTaskActivityProjector({
      lastActivityAt: key => key === 'active#0' ? 990_000 : undefined,
      actionCount: key => key === 'active#0' ? 8 : 0,
      lastAction: key => key === 'active#0' ? { kind: 'model', label: 'model call', at: new Date(990_000).toISOString() } : null,
    }, () => 1_000_000);
    expect(activity.projectWithActions(active, active.tasks[0], 0)).toMatchObject({ actionCount: 8,
      lastAction: { kind: 'model', label: 'model call', at: new Date(990_000).toISOString() } });
    const snapshot = await new AgentStateProjector(states, { latest: async() => ({ createdAt: 100_000, summary: 'old', blockers: [] }) }, () => 1_000_000, {}, activity).snapshot();
    expect(snapshot.rows[0].state).toBe('working');
    expect(snapshot.rows[0]).toMatchObject({ actionCount: 8,
      lastAction: { kind: 'model', label: 'model call', at: new Date(990_000).toISOString() } });
  });

  it('returns the complete descendant set for a root chat', async() => {
    // risk: the prompt directory and drawer omit grandchildren
    const manager = job('manager-tree', [task({ threadId: 'manager-tree-thread' })], { parentThreadId: 'root-tree' });
    const worker = job('worker-tree', [task({ threadId: 'worker-tree-thread' })], { parentThreadId: 'manager-tree-thread' });
    const outsider = job('outsider', [task({ threadId: 'outside-thread' })], { parentThreadId: 'another-root' });
    const { states } = harness([manager, worker, outsider]);
    expect((await states.descendants('root-tree')).map(candidate => candidate.jobId)).toEqual(['manager-tree', 'worker-tree']);
  });



  it('holds every state read behind successful boot reconciliation', async() => {
    // risk: startup views advertise stale running work before reconciliation
    const { states } = harness([job('startup-gate', [task()])]);
    let release!: () => void;
    states.setReadiness(new Promise<void>(resolve => { release = resolve; }));
    let settled = false;
    const read = states.refreshLive().then(value => { settled = true; return value; });
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    expect((await read).map(candidate => candidate.jobId)).toEqual(['startup-gate']);

    states.setReadiness(Promise.reject(new Error('reconcile failed')));
    await expect(states.refreshLive()).rejects.toThrow('reconcile failed');
  });

  it('serves the Live Agents projection from a bounded read even when runtime inventory has failed', async() => {
    // risk: the drawer and Live Agents stay empty whenever Docker inventory is down, and every change parses the whole job history
    const { states, store } = harness([job('visible-now', [task()])]);
    const failedReadiness = Promise.reject(new Error('runtime inventory pending/retrying'));
    // The projection intentionally never awaits readiness, so consume the fixture's rejection explicitly.
    void failedReadiness.catch(() => {});
    states.setReadiness(failedReadiness);
    const bounded = vi.fn(async(_recentMs: number) => [job('visible-now', [task()])]);
    store.jobsForProjection = bounded;
    const history = vi.spyOn(store, 'allJobs');
    const snapshot = await new AgentStateProjector(states, new EmptyTelemetry(), () => 10_000).snapshot();
    expect(snapshot.rows.map(row => row.jobId)).toEqual(['visible-now']);
    expect(bounded).toHaveBeenCalledTimes(1);
    expect(history).not.toHaveBeenCalled();
  });

  it('does not mark a stale task lost while its exact RunActivity key is fresh', async() => {
    // risk: an active model/tool turn is killed because durable start/check-in timestamps are stale
    const { store, states } = harness([job('live-activity', [task({ startedAt: 100_000 })])], 500_000);
    const activity = new AgentTaskActivityProjector({ lastActivityAt: key => key === 'live-activity#0' ? 499_500 : undefined });
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, activity, () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(0);
    expect(store.durable.get('live-activity')?.tasks[0].status).toBe('running');
  });

  it('uses the durable baseline for CAS after historic RunActivity ages into lost eligibility', async() => {
    // risk: an old model/tool activity timestamp permanently prevents a dead task from becoming lost
    const { store, states } = harness([job('aged-activity', [task({ startedAt: 100_000 })])], 500_000);
    const activity = new AgentTaskActivityProjector({ lastActivityAt: key => key === 'aged-activity#0' ? 200_000 : undefined });
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, activity, () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(1);
    expect(store.observedActivity).toEqual([100_000]);
    expect(store.durable.get('aged-activity')?.tasks[0].status).toBe('error');
  });

  it('uses the repository check-in precedence when it predates task start', async() => {
    // risk: stale CAS baseline rejects the same lost transition Postgres would accept
    const { store, states } = harness([job('historic-checkin', [task({ startedAt: 300_000 })])], 500_000);
    const reconciler = new AgentLivenessReconciler(states, {
      graph: () => false, container: async() => false, lastCheckin: async() => 200_000,
    }, new AgentTaskActivityProjector({ lastActivityAt: () => undefined }), () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(1);
    expect(store.observedActivity).toEqual([200_000]);
  });

  it('rechecks task-scoped RunActivity immediately before the lost transition', async() => {
    // risk: a model/tool turn that starts during reconciliation is falsely marked lost
    const { store, states } = harness([job('activity-race', [task({ startedAt: 100_000 })])], 500_000);
    let reads = 0;
    const activity = new AgentTaskActivityProjector({ lastActivityAt: key => key === 'activity-race#0' && ++reads === 2 ? 499_500 : undefined });
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, activity, () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(0);
    expect(store.observedActivity).toEqual([]);
    expect(store.durable.get('activity-race')?.tasks[0].status).toBe('running');
  });

  it('rechecks exact-task activity inside the serialized transition boundary', async() => {
    // risk: a live model/tool turn is killed while lost reconciliation waits behind another mutation
    const { store, cache, states } = harness([job('queued-race', [task({ startedAt: 100_000 })])], 500_000);
    let release!: () => void; let entered!: () => void; let submitted!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve });
    const didEnter = new Promise<void>(resolve => { entered = resolve });
    const didSubmit = new Promise<void>(resolve => { submitted = resolve });
    const replace = vi.spyOn(store, 'replaceState').mockImplementationOnce(async next => { entered(); await paused; store.durable.set(next.jobId, structuredClone(next)); });
    const cas = vi.spyOn(store, 'replaceStateIfActivityUnchanged');
    const realTransition = states.transitionIfActivityUnchanged.bind(states);
    const transition = vi.spyOn(states, 'transitionIfActivityUnchanged').mockImplementation((...args) => {
      const pending = realTransition(...args);
      submitted();
      return pending;
    });
    const emissions: number[] = [];
    states.onChange(version => emissions.push(version));
    const activityTimes = new Map<string, number>();
    const activity = new AgentTaskActivityProjector({ lastActivityAt: key => activityTimes.get(key) });
    const firstMutation = states.transition('queued-race', 0, { summary: 'queued mutation' });
    await didEnter;
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, activity, () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    const reconciling = reconciler.reconcile();
    await didSubmit;
    activityTimes.set('queued-race#0', 499_500);
    release();
    await firstMutation;
    const versionAfterFirstMutation = states.version;
    expect(await reconciling).toBe(0);
    expect(transition).toHaveBeenCalledTimes(1);
    expect(cas).not.toHaveBeenCalled();
    expect(store.durable.get('queued-race')?.tasks[0]).toMatchObject({ status: 'running', summary: 'queued mutation' });
    expect(cache.jobs.get('queued-race')?.tasks[0]).toMatchObject({ status: 'running', summary: 'queued mutation' });
    expect(states.version).toBe(versionAfterFirstMutation);
    expect(emissions).toEqual([versionAfterFirstMutation]);
    replace.mockRestore();
  });

  it('protects running and blocked tasks with a future durable wake without hiding blockers', async() => {
    // risk: scheduled work is falsely lost, or an actionable blocker is mislabeled parked
    const futureWake = 600_000;
    const scheduled = job('scheduled', [task({ wakeAt: futureWake }), task({ status: 'blocked', wakeAt: futureWake })]);
    const { store, states } = harness([scheduled], 500_000);
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, new AgentTaskActivityProjector({ lastActivityAt: () => undefined }), () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(0);
    expect(store.durable.get('scheduled')?.tasks.map(value => value.status)).toEqual(['running', 'blocked']);
    const rows = (await new AgentStateProjector(states, new EmptyTelemetry(), () => 500_000).snapshot()).rows;
    expect(rows.find(row => row.taskIndex === 0)?.state).toBe('parked');
    expect(rows.find(row => row.taskIndex === 1)?.state).toBe('blocked');
  });

  it('marks only a future timer wake as a scheduled wake-up, not a re-parked idle task', async() => {
    // risk: a worker parked on nothing read as "waiting on 0 agents" and kept its thread looking busy
    const timer = job('timer', [task({ status: 'parked', wakeAt: 600_000 })], { status: 'parked' });
    const idle = job('idle', [task({ status: 'parked', wakeAt: 400_000 })], { status: 'parked' });
    const { states } = harness([timer, idle], 500_000);
    const rows = (await new AgentStateProjector(states, new EmptyTelemetry(), () => 500_000).snapshot()).rows;
    expect(rows.find(row => row.jobId === 'timer')).toMatchObject({ state: 'parked', stateReason: 'scheduled wake-up' });
    expect(rows.find(row => row.jobId === 'idle')).toMatchObject({ state: 'parked', stateReason: null });
  });

  it('clears a sub-agent blocker once Sulla has delivered an answer after it', async() => {
    // risk: the live view kept a sub-agent blocked (and the chat bar lit) after Sulla answered it,
    // because the snapshot never learned when the answer arrived
    const raised = job('raised', [task()]);
    const answered = job('answered', [task()]);
    const { states } = harness([raised, answered], 10_000);
    const checkin = { createdAt: 5_000, summary: 'Ten vendors researched', blockers: ['Need the Astra account login'] };
    const telemetry = {
      latest:          async() => checkin,
      answeredForJobs: async() => ({ answered: { 0: 6_000 }, raised: { 0: 4_000 } }),
    };

    const rows = (await new AgentStateProjector(states, telemetry, () => 10_000).snapshot()).rows;

    expect(rows.find(row => row.jobId === 'raised')).toMatchObject({ state: 'blocked', stateReason: 'Need the Astra account login' });
    expect(rows.find(row => row.jobId === 'answered')?.state).not.toBe('blocked');
  });

  it('carries a long-running command into the live row and keeps the agent working', async() => {
    // risk: a worker inside one 7-minute command showed "No progress" in the chat
    const seeding = job('seeding', [task({ startedAt: 1_000 })]);
    const { states } = harness([seeding], 500_000);
    const activity = new AgentTaskActivityProjector({ lastActivityAt: () => 60_000, toolInFlight: () => ({ name: 'a command', startedAt: 80_000 }) }, () => 500_000);

    const [row] = (await new AgentStateProjector(states, new EmptyTelemetry(), () => 500_000, {}, activity).snapshot()).rows;

    expect(row).toMatchObject({ state: 'working', toolInFlight: { name: 'a command', since: new Date(80_000).toISOString() } });
  });

  it('settles a job whose blocked task already returned instead of failing and re-notifying it on every restart', async() => {
    // risk: a delivered blocked result re-derives the job as running, so each restart fails it again and wakes the parent with a stale notice
    const returned = job('returned-blocked', [
      task({ status: 'blocked', returnedAt: 2_000, finishedAt: 2_000 }),
      task({ status: 'completed', returnedAt: 2_100, finishedAt: 2_100 }),
    ], { restartResumeCount: 2 });
    const open = job('open-blocker', [task({ status: 'blocked' })], { restartResumeCount: 0 });
    const { store, states } = harness([returned, open]);
    const claimed = await states.claimInterruptedJobs(2);
    expect(claimed.exhausted.map(value => value.jobId)).toEqual([]);
    expect(claimed.resumable.map(value => value.jobId)).toEqual(['open-blocker']);
    expect(store.durable.get('returned-blocked')?.status).toBe('completed');
    expect(store.durable.get('returned-blocked')?.error).toBeUndefined();
    expect((await states.job('returned-blocked'))?.status).toBe('completed');
    expect((await states.claimInterruptedJobs(2)).exhausted.map(value => value.jobId)).toEqual([]);
  });

  it('never marks an intentionally parked future-wake task lost', async() => {
    // risk: agents/wait is mistaken for a dead worker after its quiet threshold
    const parked = job('future-wake', [task({ status: 'parked', threadId: 'future-wake-thread' })], { status: 'parked' });
    const { store, states } = harness([parked], 500_000);
    const reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null }, new AgentTaskActivityProjector({ lastActivityAt: () => undefined }), () => 500_000, { quietAfterMs: 100, lostAfterMs: 1_000 }, noGrace);
    expect(await reconciler.reconcile()).toBe(0);
    expect(store.durable.get('future-wake')).toMatchObject({ status: 'parked', tasks: [{ status: 'parked' }] });
    expect((await new AgentStateProjector(states, new EmptyTelemetry(), () => 500_000).snapshot()).rows[0].state).toBe('parked');
  });

  it('leaves cache unchanged and emits nothing when the durable write fails', async() => {
    // risk: a failed Postgres write is advertised as live state
    const { store, cache, states } = harness([job('write-failure', [task()])]);
    await states.refreshLive(); const before = structuredClone(cache.jobs.get('write-failure')); const listener = vi.fn(); states.onChange(listener);
    vi.spyOn(store, 'replaceState').mockRejectedValueOnce(new Error('postgres unavailable'));
    await expect(states.transition('write-failure', 0, { status: 'stopped' })).rejects.toThrow('postgres unavailable');
    expect(cache.jobs.get('write-failure')).toEqual(before); expect(listener).not.toHaveBeenCalled();
  });

  it('coalesces cascade stop into one committed state event', async() => {
    // risk: stop pushes duplicate or stale renderer snapshots
    const { states, cache } = harness([job('cascade', [task()])]); await states.refreshLive(); const listener = vi.fn(); states.onChange(listener);
    expect(await states.stopCascade('cascade')).toEqual(['cascade']);
    expect(cache.jobs.get('cascade')).toMatchObject({ status: 'stopped', tasks: [{ status: 'stopped' }] });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('writes every scripted transition to task and job together and emits increasing versions', async() => {
    // risk: PostgreSQL and hot cache disagree, producing ghost action buttons
    const { store, cache, states } = harness([job('sequence', [task({ status: 'queued', startedAt: undefined })])]);
    const versions: number[] = []; states.onChange(version => versions.push(version));
    for (const [taskStatus, jobStatus] of [['running', 'running'], ['parked', 'parked'], ['running', 'running'], ['stopped', 'stopped']] as const) {
      await states.transition('sequence', 0, { status: taskStatus }, { status: jobStatus, ...(jobStatus === 'stopped' ? { finishedAt: 10_000 } : {}) });
      expect(cache.jobs.get('sequence')).toEqual(store.durable.get('sequence'));
    }
    expect(versions).toHaveLength(4); expect(versions.every((version, index) => index === 0 || version > versions[index - 1])).toBe(true);
    expect(store.durable.get('sequence')).toMatchObject({ status: 'stopped', tasks: [{ status: 'stopped' }] });
  });

  it('publishes the before/after job state when a task settles so owned timers can be cancelled', async() => {
    // risk: terminal task transitions are invisible to heartbeat cleanup and leave orphan timers.
    const { states } = harness([job('heartbeat-owner', [task({ threadId: 'heartbeat-thread' })])]);
    const changed = vi.fn();
    states.onJobChange(changed);

    await states.transition('heartbeat-owner', 0, { status: 'completed', finishedAt: 20_000 });

    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'heartbeat-owner', tasks: [expect.objectContaining({ status: 'running' })] }),
      expect.objectContaining({ jobId: 'heartbeat-owner', status: 'completed', tasks: [expect.objectContaining({ status: 'completed' })] }),
    );
  });
});
