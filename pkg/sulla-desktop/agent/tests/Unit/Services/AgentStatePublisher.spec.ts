// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import '../../Support/TestHomeEnv';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';
import { AgentTaskActivityProjector } from '../../../app/Services/AgentTaskActivityProjector';
import { ToolExecutor } from '../../../controllers/ToolExecutor';
import { RunActivity } from '../../../services/RunActivity';
import { ActivityDiagnosticLogger } from '../../../services/ActivityDiagnosticLogger';
import { AgentStateClient, type AgentStateTransport, type AgentStateWindow } from '@pkg/services/agentState/AgentStateClient';
import { AGENT_STATE_CHANGED_EVENT, type AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

const { send, handle, removeHandler } = vi.hoisted(() => ({ send: vi.fn(), handle: vi.fn(), removeHandler: vi.fn() }));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send } }] },
  ipcMain: { handle, removeHandler },
}));

import { AgentStatePublisher } from '../../../../main/AgentStatePublisher';

class PublisherStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  jobsForProjection?: AgentStateStore['jobsForProjection'];
  constructor(jobs: AgentJob[]) { jobs.forEach(job => this.durable.set(job.jobId, structuredClone(job))); }
  async allJobs(): Promise<AgentJob[]> { return [...this.durable.values()].map(job => structuredClone(job)); }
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
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { await this.replaceState(job); return true; }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> {
    const root = this.durable.get(jobId); if (!root) return [];
    const threads = new Set(root.tasks.flatMap(task => task.threadId ? [task.threadId] : []));
    const found: AgentJob[] = []; let changed = true;
    while (changed) { changed = false; for (const job of this.durable.values()) {
      if (job.jobId !== jobId && (!job.parentThreadId || !threads.has(job.parentThreadId))) continue;
      if (found.some(candidate => candidate.jobId === job.jobId)) continue;
      found.push(structuredClone(job)); job.tasks.forEach(task => { if (task.threadId) threads.add(task.threadId); }); changed = true;
    } }
    return found;
  }
}

class PublisherClientTransport implements AgentStateTransport {
  private listener?: (event: unknown, snapshot: AgentStateSnapshot) => void;
  constructor(private readonly read: () => Promise<unknown>) {}
  invoke(channel: string): Promise<unknown> { return channel === 'agents:state-snapshot' ? this.read() : Promise.resolve({ ok: true }) }
  on(_channel: string, listener: (event: unknown, snapshot: AgentStateSnapshot) => void): unknown { this.listener = listener; return undefined }
  removeListener(): unknown { this.listener = undefined; return undefined }
  push(snapshot: AgentStateSnapshot): void { this.listener?.({}, snapshot) }
}

class PublisherClientHost implements AgentStateWindow {
  readonly documentListeners = new Map<string, () => void>();
  readonly listeners = new Map<string, () => void>();
  document = {
    visibilityState: 'visible',
    addEventListener: (type: string, listener: () => void) => this.documentListeners.set(type, listener),
    removeEventListener: (type: string) => this.documentListeners.delete(type),
  };
  addEventListener(type: string, listener: () => void): void { this.listeners.set(type, listener) }
  removeEventListener(type: string): void { this.listeners.delete(type) }
  setInterval(_handler: () => void, _ms: number): ReturnType<typeof setInterval> { return 1 as unknown as ReturnType<typeof setInterval> }
  clearInterval(_handle: ReturnType<typeof setInterval>): void {}
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail });
  return { promise, resolve, reject };
}

const makeJob = (jobId: string, threadId: string, parentThreadId?: string): AgentJob => ({
  jobId, status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [], parentThreadId, visibility: 'hidden',
  tasks: [{ agentId: jobId, label: jobId, prompt: 'work', status: 'running', threadId }],
});

describe('AgentStatePublisher', () => {
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it('reads saved result links by owner after finished lanes expire without exposing prompts', async() => {
    const saved = makeJob('follow', 'worker', 'manager');
    saved.status = 'completed'; saved.finishedAt = 2;
    Object.assign(saved.tasks[0], { status: 'error', completion: { status: 'completed' }, finishedAt: 2, returnedAt: 2, followUpOf: { jobId: 'old', taskIndex: 0 }, decisionIds: ['q'] });
    const store = new PublisherStore([saved, makeJob('other', 'other-worker', 'another-manager')]);
    const states = new AgentStateService(store, { jobs: new Map() }, () => 1_000_000);
    const publisher = new AgentStatePublisher(states, new AgentStateProjector(states, { latest: () => Promise.resolve(null) }, () => 1_000_000));
    publisher.register();
    const read = handle.mock.calls.find(call => call[0] === 'agents:result-tracking')![1];
    const result = await read({}, 'manager');
    expect(result).toEqual([{ jobId: 'follow', taskIndex: 0, threadId: 'worker', status: 'completed', followUpOf: { jobId: 'old', taskIndex: 0 }, decisionIds: ['q'] }]);
    expect(JSON.stringify(result)).not.toContain('prompt');
    expect(store.durable.get('follow')!.tasks[0].status).toBe('error');
    publisher.dispose();
  });

  it('shares slow IPC and event snapshots and publishes a trailing update', async() => {
    vi.useFakeTimers();
    const states = new AgentStateService(new PublisherStore([]), { jobs: new Map() });
    const projector = new AgentStateProjector(states, { latest: async() => null });
    let release!: (snapshot: Awaited<ReturnType<typeof projector.snapshot>>) => void;
    const read = vi.spyOn(projector, 'snapshot').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();
    const ipcRead = handle.mock.calls.at(-1)![1] as () => ReturnType<typeof projector.snapshot>;
    const requested = ipcRead();
    states.touch();
    await vi.advanceTimersByTimeAsync(10);
    states.touch();
    states.touch();
    await vi.advanceTimersByTimeAsync(100);
    expect(read).toHaveBeenCalledTimes(1);
    release({ version: 1, generatedAt: new Date(0).toISOString(), rows: [] });
    await requested;
    await vi.advanceTimersByTimeAsync(10);
    expect(read).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(call => call[1].version)).toEqual([1, states.version]);
    publisher.dispose();
  });

  it('publishes an older IPC snapshot with its captured revision before retrying the latest', async() => {
    vi.useFakeTimers();
    const states = new AgentStateService(new PublisherStore([]), { jobs: new Map() }, () => 1);
    const projector = new AgentStateProjector(states, { latest: async() => null });
    let release!: (snapshot: Awaited<ReturnType<typeof projector.snapshot>>) => void;
    const read = vi.spyOn(projector, 'snapshot').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();
    const ipcRead = handle.mock.calls.at(-1)![1] as () => ReturnType<typeof projector.snapshot>;
    const requested = ipcRead();
    await vi.advanceTimersByTimeAsync(0);
    states.touch();
    await vi.advanceTimersByTimeAsync(10);
    release({ version: 1, generatedAt: new Date(0).toISOString(), rows: [] });
    await requested;
    await vi.advanceTimersByTimeAsync(10);
    expect(read).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(call => call[1].version)).toEqual([1, states.version]);
    expect(send.mock.calls.map(call => call[1].revision)).toEqual([
      undefined,
      { sourceGeneration: states.version, sequence: 1 },
    ]);
    publisher.dispose();
  });

  it('publishes an old IPC read honestly then sends one fresh trailing snapshot after a durable write', async() => {
    // risk: relabeling old rows as current misleads renderer ordering and hides a durable transition.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(10_000));
    const initial = makeJob('publish-race', 'publish-race-thread');
    const store = new PublisherStore([initial]);
    const pendingRead = deferred<AgentJob[]>();
    const durableReads = vi.fn()
      .mockImplementationOnce(() => pendingRead.promise)
      .mockImplementation(async() => [...store.durable.values()].map(job => structuredClone(job)));
    store.jobsForProjection = durableReads;
    const states = new AgentStateService(store, { jobs: new Map() }, () => 10_000);
    const projector = new AgentStateProjector(states, { latest: async() => null }, () => Date.now());
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();
    const initialGeneration = states.version;
    const ipcRead = handle.mock.calls.at(-1)![1] as () => Promise<AgentStateSnapshot>;
    const ipcPending = ipcRead();
    await vi.waitFor(() => expect(durableReads).toHaveBeenCalledOnce());

    await states.transition(initial.jobId, 0, { status: 'parked' });
    const currentGeneration = states.version;
    await vi.advanceTimersByTimeAsync(10);
    expect(durableReads).toHaveBeenCalledOnce();

    pendingRead.resolve([structuredClone(initial)]);
    const staleIpc = await ipcPending;
    expect(staleIpc.revision).toEqual({ sourceGeneration: initialGeneration, sequence: 1 });
    expect(staleIpc.rows[0].state).toBe('working');
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1]).toMatchObject({
      version: initialGeneration,
      revision: { sourceGeneration: initialGeneration, sequence: 1 },
      rows: [expect.objectContaining({ jobId: initial.jobId, state: 'working' })],
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(durableReads).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatchObject({
      version: currentGeneration,
      revision: { sourceGeneration: currentGeneration, sequence: 2 },
      rows: [expect.objectContaining({ jobId: initial.jobId, state: 'parked' })],
    });
    publisher.dispose();
  });

  it('republishes a transient change during enrichment without rereading durable jobs', async() => {
    // risk: same-generation presentation changes are lost or cause one unnecessary database read each second.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(20_000));
    const store = new PublisherStore([makeJob('transient-publish', 'transient-thread')]);
    const durableReads = vi.spyOn(store, 'jobsForList');
    const states = new AgentStateService(store, { jobs: new Map() }, () => 20_000);
    const pendingTelemetry = deferred<Record<string, Record<number, null>>>();
    const latestForJobs = vi.fn().mockReturnValueOnce(pendingTelemetry.promise).mockResolvedValue({});
    const projector = new AgentStateProjector(states, { latest: async() => null, latestForJobs }, () => Date.now());
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();
    const ipcRead = handle.mock.calls.at(-1)![1] as () => Promise<AgentStateSnapshot>;
    const ipcPending = ipcRead();
    await vi.waitFor(() => expect(latestForJobs).toHaveBeenCalledOnce());
    const initialGeneration = states.version;

    states.notifyPresentationChange();
    const currentGeneration = states.version;
    await vi.advanceTimersByTimeAsync(10);
    pendingTelemetry.resolve({});
    const first = await ipcPending;
    expect(first.revision?.sourceGeneration).toBe(initialGeneration);
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1]).toMatchObject({
      version: initialGeneration,
      revision: { sourceGeneration: initialGeneration, sequence: 1 },
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(latestForJobs).toHaveBeenCalledTimes(2);
    expect(durableReads).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatchObject({
      version: currentGeneration,
      revision: { sourceGeneration: currentGeneration, sequence: 2 },
    });
    publisher.dispose();
  });

  it('publishes increasing revisions through slow builds, then settles on one latest push without extra durable reads', async() => {
    // risk: transient activity that outpaces serial projection builds starves every renderer push.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(25_000));
    const store = new PublisherStore([makeJob('starving-publisher', 'starving-thread')]);
    const durableReads = vi.spyOn(store, 'jobsForList');
    const states = new AgentStateService(store, { jobs: new Map() }, () => 25_000);
    const telemetry = [deferred<Record<string, Record<number, null>>>(), deferred<Record<string, Record<number, null>>>(), deferred<Record<string, Record<number, null>>>()];
    let telemetryIndex = 0;
    const latestForJobs = vi.fn(() => telemetry[telemetryIndex++].promise);
    const projector = new AgentStateProjector(states, { latest: async() => null, latestForJobs }, () => Date.now());
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();

    states.notifyPresentationChange();
    const firstGeneration = states.version;
    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(latestForJobs).toHaveBeenCalledTimes(1));
    states.notifyPresentationChange();
    const secondGeneration = states.version;
    telemetry[0].resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0][1].revision).toEqual({ sourceGeneration: firstGeneration, sequence: 1 });

    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(latestForJobs).toHaveBeenCalledTimes(2));
    states.notifyPresentationChange();
    const latestGeneration = states.version;
    telemetry[1].resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1].revision).toEqual({ sourceGeneration: secondGeneration, sequence: 2 });

    await vi.advanceTimersByTimeAsync(10);
    await vi.waitFor(() => expect(latestForJobs).toHaveBeenCalledTimes(3));
    telemetry[2].resolve({});
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][1].revision).toEqual({ sourceGeneration: latestGeneration, sequence: 3 });
    expect(send.mock.calls.map(call => call[1].revision.sourceGeneration)).toEqual([
      firstGeneration, secondGeneration, latestGeneration,
    ]);
    expect(durableReads).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(3);
    expect(latestForJobs).toHaveBeenCalledTimes(3);
    expect(durableReads).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    publisher.dispose();
  });

  it('shares overlapping IPC subscribers and serves staggered visible resyncs from the durable cache', async() => {
    // risk: multiple windows multiply agent_jobs reads despite one current projection cache.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(30_000));
    const store = new PublisherStore([makeJob('subscriber-cache', 'subscriber-thread')]);
    const durableReads = vi.spyOn(store, 'jobsForList');
    const states = new AgentStateService(store, { jobs: new Map() }, () => 30_000);
    const pendingTelemetry = deferred<Record<string, Record<number, null>>>();
    const latestForJobs = vi.fn().mockReturnValueOnce(pendingTelemetry.promise).mockResolvedValue({});
    const projector = new AgentStateProjector(states, { latest: async() => null, latestForJobs }, () => Date.now());
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();
    const ipcRead = handle.mock.calls.at(-1)![1] as () => Promise<AgentStateSnapshot>;
    const firstTransport = new PublisherClientTransport(ipcRead);
    const secondTransport = new PublisherClientTransport(ipcRead);
    const first = new AgentStateClient(firstTransport, new PublisherClientHost());
    const second = new AgentStateClient(secondTransport, new PublisherClientHost());

    const firstStart = first.start();
    const secondStart = second.start();
    await vi.waitFor(() => expect(latestForJobs).toHaveBeenCalledOnce());
    expect(durableReads).toHaveBeenCalledOnce();
    pendingTelemetry.resolve({});
    await Promise.all([firstStart, secondStart]);
    expect(first.snapshot.value.revision).toEqual(second.snapshot.value.revision);

    await first.resync();
    const firstStaggered = first.snapshot.value;
    await second.resync();
    expect(firstStaggered.revision).toEqual({ sourceGeneration: states.version, sequence: 2 });
    expect(second.snapshot.value.revision).toEqual({ sourceGeneration: states.version, sequence: 3 });
    expect(latestForJobs).toHaveBeenCalledTimes(3);
    expect(durableReads).toHaveBeenCalledOnce();

    first.stop();
    second.stop();
    publisher.dispose();
  });

  it('does not deliver an outstanding snapshot after disposal', async() => {
    vi.useFakeTimers();
    const states = new AgentStateService(new PublisherStore([]), { jobs: new Map() });
    const projector = new AgentStateProjector(states, { latest: async() => null });
    let release!: (snapshot: Awaited<ReturnType<typeof projector.snapshot>>) => void;
    vi.spyOn(projector, 'snapshot').mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();
    states.touch();
    await vi.advanceTimersByTimeAsync(10);
    publisher.dispose();
    release({ version: 1, generatedAt: new Date(0).toISOString(), rows: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(send).not.toHaveBeenCalled();
  });

  it('publishes one coalesced snapshot after a manager cascade stops every descendant', async() => {
    // risk: a cascade emits partial trees or duplicate renderer updates
    vi.useFakeTimers();
    const store = new PublisherStore([
      makeJob('manager', 'manager-thread'),
      makeJob('worker', 'worker-thread', 'manager-thread'),
      makeJob('grandchild', 'grandchild-thread', 'worker-thread'),
    ]);
    const states = new AgentStateService(store, { jobs: new Map() });
    const projector = new AgentStateProjector(states, { latest: async() => null });
    const publisher = new AgentStatePublisher(states, projector, 10);
    publisher.register();

    expect(await states.stopCascade('manager')).toEqual(['manager', 'worker', 'grandchild']);
    await vi.advanceTimersByTimeAsync(10);

    expect(send).toHaveBeenCalledTimes(1);
    const snapshot = send.mock.calls[0][1];
    expect(snapshot.rows.map((row: { state: string }) => row.state)).toEqual(['stopped', 'stopped', 'stopped']);
    publisher.dispose();
  });

  it('publishes exact cumulative request and tool-boundary counts with the latest safe action', async() => {
    // risk: coalesced snapshots drop real actions or include token/liveness noise
    vi.useFakeTimers();
    vi.setSystemTime(new Date(10_000));
    const activity = RunActivity;
    const jobId = 'meter-job-s1-test';
    const store = new PublisherStore([makeJob(jobId, 'worker-thread')]);
    const durableReads = vi.spyOn(store, 'jobsForList');
    const states = new AgentStateService(store, { jobs: new Map() });
    const taskActivity = new AgentTaskActivityProjector(activity, () => Date.now());
    const projector = new AgentStateProjector(states, { latest: async() => null }, () => Date.now(), {}, taskActivity);
    const publisher = new AgentStatePublisher(states, projector, 10, activity, 1_000);
    publisher.register();
    const metadata = { activityKeys: ['manager#0', `${ jobId }#0`] };
    const executor = new ToolExecutor({
      nodeId: 'meter-test', nodeName: 'Meter test', currentNodeRunContext: null,
      wsChatMessage: async() => true, bumpStateVersion: () => {},
    } as any);
    Object.defineProperty(executor, 'dispatchToWebSocket', { configurable: true, value: async() => true });
    const state = { metadata: { ...metadata, wsChannel: 'meter-test', threadId: 'worker-thread' }, messages: [] } as any;

    activity.recordActionForMetadata(metadata, 'request_start');
    activity.recordActionForMetadata(metadata, 'request_start');
    await executor.emitToolCallEvent(state, 'tool-1', 'mcp__sulla-native__files_search', { query: 'SYNTHETIC_SECRET' });
    await executor.emitToolResultEvent(state, 'tool-1', true, undefined, { matches: [] });
    await executor.emitToolCallEvent(state, 'tool-2', 'mcp__sulla-native__github_get_pr', { number: 2988 });
    await executor.emitToolResultEvent(state, 'tool-2', true, undefined, { state: 'open' });
    activity.touch(metadata);
    const firstLastAction = activity.lastAction(`${ jobId }#0`);

    await vi.advanceTimersByTimeAsync(10);
    expect(send).toHaveBeenCalledTimes(1);
    const firstRow = send.mock.calls[0][1].rows.find((row: any) => row.jobId === jobId);
    expect(firstRow).toMatchObject({
      actionCount: 4,
      lastAction: firstLastAction,
    });
    expect(JSON.stringify(firstRow.lastAction)).not.toContain('SYNTHETIC_SECRET');

    activity.recordActionForMetadata(metadata, 'request_start');
    await executor.emitToolCallEvent(state, 'tool-3', 'Bash', { command: 'git status --token SYNTHETIC_SECRET' });
    await executor.emitToolResultEvent(state, 'tool-3', true, undefined, { stdout: 'ok' });
    await vi.advanceTimersByTimeAsync(999);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11);

    expect(send).toHaveBeenCalledTimes(2);
    const secondRow = send.mock.calls[1][1].rows.find((row: any) => row.jobId === jobId);
    expect(secondRow.actionCount).toBe(6);
    expect(secondRow.lastAction.label).toBe('bash');
    expect(durableReads).toHaveBeenCalledTimes(1);
    publisher.dispose();
    activity.end(`${ jobId }#0`);
  });

  it('emits a publisher diagnostic under the task activity key, not the row key', async() => {
    // risk: observability — the publisher stage was silently rejected because rows use jobId:taskIndex
    vi.useFakeTimers();
    vi.setSystemTime(new Date(20_000));
    const jobId = 'meter-diag-job';
    const lines: string[] = [];
    const diagnostics = new ActivityDiagnosticLogger({ debug: line => { lines.push(line) } }, () => Date.now());
    const states = new AgentStateService(new PublisherStore([makeJob(jobId, 'worker-thread')]), { jobs: new Map() });
    const taskActivity = new AgentTaskActivityProjector(RunActivity, () => Date.now());
    const projector = new AgentStateProjector(states, { latest: async() => null }, () => Date.now(), {}, taskActivity);
    const publisher = new AgentStatePublisher(states, projector, 10, RunActivity, 1_000, diagnostics);
    publisher.register();
    RunActivity.begin(`${ jobId }#0`);
    RunActivity.recordAction(`${ jobId }#0`, 'request_start');

    await vi.advanceTimersByTimeAsync(1_100);

    expect(lines.some(line => line.startsWith(`[activity-diag] publisher key=${ jobId }#0 actionCount=1 `))).toBe(true);
    publisher.dispose();
    RunActivity.end(`${ jobId }#0`);
  });

  it('does not record a tool completion for a provider transcript id', async() => {
    // risk: activity accuracy — provider transcript results overwrote the live tool label with 'tool'
    const executor = new ToolExecutor({
      nodeId: 'meter-test', nodeName: 'Meter test', currentNodeRunContext: null,
      wsChatMessage: async() => true, bumpStateVersion: () => {},
    } as any);
    Object.defineProperty(executor, 'dispatchToWebSocket', { configurable: true, value: async() => true });
    const record = vi.spyOn(RunActivity, 'recordActionForMetadata');
    const state = { metadata: { activityKeys: ['provider-kind#0'], wsChannel: 'meter-test', threadId: 'worker-thread' }, messages: [] } as any;

    await executor.emitToolResultEvent(state, 'run-turn-item_0', true, undefined, undefined, undefined, 'provider');
    await executor.emitToolResultEvent(state, 'native-1', true, undefined, undefined);

    expect(record.mock.calls.map(call => [call[1], call[3]])).toEqual([['tool_end', 'native-1']]);
    record.mockRestore();
  });
});

// Story: Jonathon receives authoritative wake state inside isolated chat tabs so old status pop-ups and avatar blinks stay suppressed
// Asked: 2026-12-10 · Source: wake-load epic S6 review brief, F1
// Catches: AgentStatePublisher bypassing the all-internal-renderer broadcaster
it('publishes snapshots through the internal renderer broadcaster', async() => {
  const snapshot: AgentStateSnapshot = { version: 9, generatedAt: new Date(0).toISOString(), rows: [] };
  const renderers = { send: vi.fn(() => 2) };
  const publisher = new AgentStatePublisher(
    { version: 9 } as any,
    { snapshot: vi.fn().mockResolvedValue(snapshot) } as any,
    0,
    { onChange: () => () => undefined },
    1_000,
    { publishRow: vi.fn() } as any,
    renderers as any,
  );

  await (publisher as any).publish();

  expect(renderers.send).toHaveBeenCalledWith(AGENT_STATE_CHANGED_EVENT, snapshot);
});
