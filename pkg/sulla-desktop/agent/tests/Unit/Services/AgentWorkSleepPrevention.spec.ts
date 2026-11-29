// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { AgentWorkSleepPrevention, type AgentWorkPowerHold } from '../../../app/Services/AgentWorkSleepPrevention';
import { LazySleepPreventionHold, type ChatActivityPowerApi } from '../../../app/Services/LazySleepPreventionHold';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';

class InMemoryAgentJobStore implements AgentStateStore {
  private readonly durable = new Map<string, AgentJob>();

  constructor(jobs: AgentJob[] = []) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { return [...this.durable.values()].map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> { const job = this.durable.get(jobId); return job && structuredClone(job) }
  async jobsForList(limit: number, includeFinished: boolean): Promise<AgentJob[]> {
    const jobs = await this.allJobs();
    const active = jobs.filter(job => ['running', 'parked'].includes(job.status));
    return includeFinished ? [...active, ...jobs.filter(job => !['running', 'parked'].includes(job.status)).slice(0, limit)] : active;
  }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = await this.job(jobId); return job ? [job] : [] }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true }
}

const task = (overrides: Partial<AgentJobTask> = {}): AgentJobTask => ({ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', ...overrides });
const job = (jobId: string, tasks: AgentJobTask[] = [task()], visibility: AgentJob['visibility'] = 'hidden'): AgentJob =>
  ({ jobId, status: 'running', createdAt: 1, finishedAt: null, taskCount: tasks.length, results: [], tasks, visibility });

function stateHarness(jobs: AgentJob[] = []) {
  const store = new InMemoryAgentJobStore(jobs);
  return { store, states: new AgentStateService(store, { jobs: new Map() }) };
}

/** Records the real hold transitions the power service would see. */
class RecordingPowerHold implements AgentWorkPowerHold {
  readonly calls: string[] = [];
  acquire(key: string): void { this.calls.push(`acquire:${ key }`) }
  release(key: string): void { this.calls.push(`release:${ key }`) }
}

const setTask = (states: AgentStateService, jobId: string, taskIndex: number, patch: Partial<AgentJobTask>) =>
  states.update(jobId, current => ({ ...current, tasks: current.tasks.map((child, index) => index === taskIndex ? { ...child, ...patch } : child) }));

describe('agent work sleep prevention', () => {
  it('holds only while a hidden runner is executing, not for a durable running row alone', async() => {
    // risk: the Mac never idle-sleeps because a queued, crashed or waiting row says "running" for days.
    const { states } = stateHarness();
    const hold = new RecordingPowerHold();
    const work = new AgentWorkSleepPrevention(states, hold);

    await states.create(job('job-a', [task({ status: 'queued' })]));
    await setTask(states, 'job-a', 0, { status: 'running' });
    expect(hold.calls).toEqual([]);

    work.taskRunnerStarted('job-a', 0);
    expect(hold.calls).toEqual(['acquire:agent-work']);
    work.taskRunnerEnded('job-a', 0);
    expect(hold.calls).toEqual(['acquire:agent-work', 'release:agent-work']);
  });

  it('releases while the task waits on the human with an open blocker and re-acquires when it resumes', async() => {
    // risk: a worker blocked on Jonathon keeps caffeinate on until he answers, possibly days later.
    const { states } = stateHarness();
    const hold = new RecordingPowerHold();
    const work = new AgentWorkSleepPrevention(states, hold);
    await states.create(job('job-b'));
    work.taskRunnerStarted('job-b', 0);

    await setTask(states, 'job-b', 0, { status: 'blocked' });
    expect(hold.calls).toEqual(['acquire:agent-work', 'release:agent-work']);
    await setTask(states, 'job-b', 0, { status: 'running' });
    expect(hold.calls).toEqual(['acquire:agent-work', 'release:agent-work', 'acquire:agent-work']);
  });

  it('never holds for an idle tab job, but holds for its live chat turn', async() => {
    // risk: a tab job idling on the human prevents sleep; or a live tab turn is App-Napped mid-run.
    const { states } = stateHarness();
    const hold = new RecordingPowerHold();
    const work = new AgentWorkSleepPrevention(states, hold);
    // Only hidden runners call taskRunnerStarted; a tab job is held only through its chat run.
    await states.create(job('tab-job', [task()], 'tab'));
    expect(hold.calls).toEqual([]);

    work.chatRunStarted('sulla-desktop:tab-thread');
    work.chatRunStarted('sulla-desktop:tab-thread');
    expect(hold.calls).toEqual(['acquire:agent-work']);
    work.chatRunEnded('sulla-desktop:tab-thread');
    work.chatRunEnded('sulla-desktop:tab-thread');
    expect(hold.calls).toEqual(['acquire:agent-work', 'release:agent-work']);
  });

  it('keeps the hold while a sibling runner or an overlapping runner for the same task is still live', async() => {
    // risk: one worker finishing releases sleep prevention while another worker is still running.
    const { states } = stateHarness();
    const hold = new RecordingPowerHold();
    const work = new AgentWorkSleepPrevention(states, hold);
    await states.create(job('job-c', [task(), task()]));

    work.taskRunnerStarted('job-c', 0);
    work.taskRunnerStarted('job-c', 1);
    work.taskRunnerStarted('job-c', 1);
    await setTask(states, 'job-c', 0, { status: 'completed', returnedAt: 5 });
    work.taskRunnerEnded('job-c', 0);
    work.taskRunnerEnded('job-c', 1);
    expect(hold.calls).toEqual(['acquire:agent-work']);
    work.taskRunnerEnded('job-c', 1);
    work.taskRunnerEnded('job-c', 1);
    expect(hold.calls).toEqual(['acquire:agent-work', 'release:agent-work']);
  });

  it('holds a chat-activity lease (caffeinate + prevent-app-suspension) and loads the power module only on first use', async() => {
    // risk: hidden workers lose prevent-app-suspension, or loading the job provider crashes on a partial power module.
    const { states } = stateHarness();
    const api: ChatActivityPowerApi = { acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() };
    const load = vi.fn(async() => api);
    const lazy = new LazySleepPreventionHold(load);
    const work = new AgentWorkSleepPrevention(states, lazy);
    await states.create(job('job-d'));
    expect(load).not.toHaveBeenCalled();

    work.taskRunnerStarted('job-d', 0);
    work.taskRunnerEnded('job-d', 0);
    await lazy.settled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(api.acquireChatActivity).toHaveBeenCalledWith('agent-work');
    expect(api.releaseChatActivity).toHaveBeenCalledWith('agent-work');
    expect(vi.mocked(api.acquireChatActivity).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(api.releaseChatActivity).mock.invocationCallOrder[0]);
  });

  it('logs and survives a power module that cannot load, then retries it on the next transition', async() => {
    // risk: a failed import throws into job-state listeners and breaks unrelated job writes.
    const api: ChatActivityPowerApi = { acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() };
    const load = vi.fn().mockRejectedValueOnce(new Error('module unavailable')).mockResolvedValue(api);
    const warn = vi.fn();
    const lazy = new LazySleepPreventionHold(load, warn);

    lazy.acquire('agent-work');
    await lazy.settled();
    expect(warn).toHaveBeenCalledTimes(1);
    lazy.release('agent-work');
    await lazy.settled();
    expect(api.releaseChatActivity).toHaveBeenCalledWith('agent-work');
  });
});
