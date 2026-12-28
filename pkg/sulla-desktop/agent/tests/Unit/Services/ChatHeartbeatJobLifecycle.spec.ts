// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
// wake mirrors BackendGraphWebSocketService.wakeParkedAgent(channel, threadId, message, agentId, metadata).
const network = vi.hoisted(() => ({
  wake: vi.fn(async(_channel: string, _threadId: string, _message: string, _agentId?: string, _metadata?: Record<string, unknown>) => true),
  wakeChat: vi.fn(async(_channel: string, _threadId: string) => true),
}));
vi.mock('@pkg/agent/services/AgentWaitServices', () => ({ agentWaitProvider: { repository: { pending: async() => null } } }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({
  BackendGraphWebSocketService: { isThreadExecutionOwned: () => false },
  getBackendGraphWebSocketService: () => ({ wakeParkedAgent: network.wake, wakeChatHeartbeat: network.wakeChat }),
}));

import { ChatHeartbeatServiceProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import { AgentStateService, type AgentStateStore } from '@pkg/agent/app/Services/AgentStateService';
import type { AgentJob, AgentJobTask } from '@pkg/agent/tools/agents/jobRegistry';
import type { ChatHeartbeatConfig } from '@pkg/shared/chatHeartbeat';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';

const MINUTE = 60_000;
const SIX_HOURS_MS = 6 * 60 * MINUTE;
const START = Date.UTC(2026, 10, 24, 20, 0, 0);

/** The durable agent_jobs table, in memory, behind the real AgentStateService. */
class MemoryJobStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)) }
  async allJobs(): Promise<AgentJob[]> { return [...this.durable.values()].map(job => structuredClone(job)) }
  async job(jobId: string): Promise<AgentJob | undefined> {
    const job = this.durable.get(jobId);
    return job ? structuredClone(job) : undefined;
  }
  async jobsForList(_limit: number, includeFinished: boolean): Promise<AgentJob[]> {
    return (await this.allJobs()).filter(job => includeFinished || ['running', 'parked'].includes(job.status));
  }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)) }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)) }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> {
    const job = this.durable.get(jobId);
    return job ? [structuredClone(job)] : [];
  }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true }
}

const task = (overrides: Partial<AgentJobTask> = {}): AgentJobTask =>
  ({ agentId: 'codex-sol-worker', label: 'Worker', prompt: 'work', status: 'parked', startedAt: START, ...overrides });
const job = (jobId: string, tasks: AgentJobTask[], overrides: Partial<AgentJob> = {}): AgentJob => ({
  jobId, status: 'parked', createdAt: START, finishedAt: null, taskCount: tasks.length, results: [], tasks,
  visibility: 'hidden', parentChannel: 'sulla-desktop', ...overrides,
});

/** The real provider, authority and delivery over the real job-state service. */
function harness(jobs: AgentJob[], heartbeats = new MemoryHeartbeatStore(), records = new MemoryChatHeartbeatStore()) {
  const store = new MemoryJobStore(jobs);
  const states = new AgentStateService(store, { jobs: new Map() }, () => Date.now());
  const provider = new ChatHeartbeatServiceProvider({
    jobChanges: states,
    jobHeartbeats: heartbeats, records,
    getJob: jobId => store.job(jobId),
    hasRunningChildren: async() => false,
    taskForThread: async(threadId) => {
      for (const candidate of await store.allJobs()) {
        const taskIndex = candidate.tasks.findIndex(entry => entry.threadId === threadId);
        if (taskIndex >= 0) return { jobId: candidate.jobId, taskIndex, jobStatus: candidate.status, taskStatus: candidate.tasks[taskIndex].status };
      }
      return null;
    },
    now: () => Date.now(),
  });
  const authority = provider.scheduler();
  const configure = (threadId: string, config: Partial<ChatHeartbeatConfig>) =>
    authority.configure(threadId, config, () => provider.route(threadId, 'sulla-desktop'));
  return { states, authority, provider, records, configure };
}

describe('delegated job heartbeat lifecycle', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START); network.wake.mockClear(); network.wakeChat.mockClear() });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('routes composer configuration to the exact delegated task and persists OFF', async() => {
    // risk: sending a delegated heartbeat as a plain user turn or losing the exact target after restart.
    const { configure, records } = harness([job('tab-job', [task({ threadId: 'other' }), task({ threadId: 'tab-thread' })], { visibility: 'tab' })]);
    const status = await configure('tab-thread', { intervalMinutes: 1, message: 'Check in.', setBy: 'human' });
    expect(status).toMatchObject({ enabled: true, intervalMinutes: 1, setBy: 'human', expiresAt: START + SIX_HOURS_MS });
    expect(await records.all()).toEqual([expect.objectContaining({
      threadId: 'tab-thread', target: { jobId: 'tab-job', taskIndex: 1 }, enabled: true, intervalMinutes: 1,
    })]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(network.wake).toHaveBeenCalledTimes(1);
    expect(network.wake.mock.calls[0]?.[1]).toBe('tab-thread');
    expect(network.wakeChat).not.toHaveBeenCalled();

    const off = await configure('tab-thread', { intervalMinutes: 0 });
    expect(await records.all()).toEqual([expect.objectContaining({
      threadId: 'tab-thread', enabled: false, intervalMinutes: null, revision: off.revision,
    })]);
  });

  it('rehydrates the exact job target and delivers one overdue beat on restart', async() => {
    // risk: restart loses a due beat, bursts old intervals, or moves the contract's 6 h default expiry.
    const jobs = [job('restarted-job', [task({ threadId: 'restarted-thread' })], { visibility: 'tab' })];
    const { configure, records } = harness(jobs);
    const initial = await configure('restarted-thread', { intervalMinutes: 2, message: 'Keep going.' });
    vi.clearAllTimers();
    vi.setSystemTime(START + 2 * MINUTE);

    const { authority } = harness(jobs, new MemoryHeartbeatStore(), records);
    expect(await authority.read('restarted-thread')).toMatchObject({
      enabled: true, intervalMinutes: 2, startedAt: initial.startedAt, expiresAt: START + SIX_HOURS_MS,
      nextAt: START + 2 * MINUTE,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(network.wake).toHaveBeenCalledTimes(1);
    expect(await authority.read('restarted-thread')).toMatchObject({ nextAt: START + 4 * MINUTE });
    expect(await records.all()).toEqual([expect.objectContaining({
      target: { jobId: 'restarted-job', taskIndex: 0 }, intervalMinutes: 2, startedAt: START, expiresAt: START + SIX_HOURS_MS,
    })]);
  });

  it('does not let an initial status read overwrite an eligible legacy job heartbeat', async() => {
    // risk: a tab opening before startup recovery destroys the surviving durable schedule.
    const record = {
      jobId: 'raced-job', taskIndex: 0, threadId: 'raced-thread', channel: 'sulla-desktop',
      config: { intervalMinutes: 10, message: 'Keep going.' },
      startedAt: START - MINUTE, expiresAt: START - MINUTE + SIX_HOURS_MS, setBy: 'agent' as const,
    };
    const legacy = new MemoryHeartbeatStore([record]);
    const { provider, authority, records } = harness([job('raced-job', [task({ threadId: 'raced-thread' })])], legacy);

    const initial = await authority.read('raced-thread');
    await provider.rehydrateJobHeartbeats();
    // Legacy contract-less rows get the 6 h default from restore time (Dec 28, 2026 contracts epic).
    expect(initial).toMatchObject({ enabled: true, intervalMinutes: 10, expiresAt: START + SIX_HOURS_MS });
    expect(await authority.read('raced-thread')).toEqual(initial);
    expect(await records.all()).toHaveLength(1);
    expect(legacy.records).toEqual([record]);
  });

  // Story: a heartbeat never outlives the job task that owns it
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic) — replaces the earlier
  // rule that a finished job thread fell back to the chat delivery path.
  // Catches: a heartbeat armed on a finished job thread that nothing will ever turn off
  it('keeps plain chats on the chat delivery path and refuses finished job threads', async() => {
    const { configure, records } = harness([job('done-job', [task({ threadId: 'done-thread', status: 'completed' })], { status: 'completed' })]);
    expect(await configure('plain-chat', { intervalMinutes: 1 })).toMatchObject({ enabled: true, intervalMinutes: 1 });
    await expect(configure('done-thread', { intervalMinutes: 1 })).rejects.toThrow(/already ended/);
    expect((await records.all()).map(row => [row.threadId, row.target])).toEqual([['plain-chat', undefined]]);

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(network.wakeChat.mock.calls.map(call => call[1])).toEqual(['plain-chat']);
    expect(network.wake).not.toHaveBeenCalled();
  });

  it('replaces a stale child-job binding with the parent chat route on configuration', async() => {
    // risk: a parent chat's beat is still addressed to a stopped child.
    const { authority, configure, records } = harness([
      job('stopped-child', [task({ threadId: 'child-thread' })], { status: 'stopped', parentThreadId: 'parent-thread' }),
    ]);
    await authority.configure('parent-thread', { intervalMinutes: 5 }, async() => ({
      channel: 'sulla-desktop', target: { jobId: 'stopped-child', taskIndex: 0 },
    }));
    expect(await configure('parent-thread', { intervalMinutes: 1 })).toMatchObject({ enabled: true, intervalMinutes: 1 });
    expect((await records.all())[0]?.target).toBeUndefined();

    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(network.wakeChat).toHaveBeenCalledTimes(1);
    expect(network.wake).not.toHaveBeenCalled();
  });

  it('persists OFF when the job is stopped through the real stop cascade', async() => {
    // risk: stopping a worker leaves a schedule that wakes it again.
    const { authority, states, configure, records } = harness([job('stopped-job', [task({ threadId: 'stopped-thread' })])]);
    await configure('stopped-thread', { intervalMinutes: 5, setBy: 'agent', contract: { done: 'Worker finished' } } as any);
    expect((await records.all())[0]?.enabled).toBe(true);

    expect(await states.stopCascade('stopped-job', 'human', 'Stopped by manager')).toEqual(['stopped-job']);
    await vi.advanceTimersByTimeAsync(0);
    expect(await authority.read('stopped-thread')).toMatchObject({ enabled: false, actor: 'system' });
    await vi.advanceTimersByTimeAsync(SIX_HOURS_MS);
    expect(await authority.read('stopped-thread')).toMatchObject({ enabled: false, actor: 'system' });
    expect((await records.all())[0]).toMatchObject({ enabled: false, target: { jobId: 'stopped-job', taskIndex: 0 } });
    expect(network.wake).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the heartbeat of a resumed job on its original deadline', async() => {
    // risk: restart recovery is mistaken for terminal settlement.
    const startedAt = START - 60 * MINUTE;
    const legacy = new MemoryHeartbeatStore([{
      jobId: 'resumed-job', taskIndex: 0, threadId: 'resumed-thread', channel: 'sulla-desktop',
      config: { intervalMinutes: 15, message: 'Keep going.' }, startedAt, expiresAt: startedAt + SIX_HOURS_MS, setBy: 'agent',
    }]);
    const { provider, authority, states, records } = harness(
      [job('resumed-job', [task({ threadId: 'resumed-thread', status: 'running' })], { status: 'running' })], legacy,
    );

    await provider.rehydrateJobHeartbeats();
    const claimed = await states.claimInterruptedJobs();
    expect(claimed.resumable.map(entry => entry.jobId)).toEqual(['resumed-job']);
    expect(await authority.read('resumed-thread')).toMatchObject({ enabled: true, intervalMinutes: 15, startedAt, expiresAt: START + SIX_HOURS_MS });
    expect((await records.all())[0]?.target).toEqual({ jobId: 'resumed-job', taskIndex: 0 });
  });
});
