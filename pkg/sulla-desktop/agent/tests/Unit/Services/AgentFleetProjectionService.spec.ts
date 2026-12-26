// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
import { AgentFleetProjectionService } from '../../../app/Services/AgentFleetProjectionService';
import { AgentLineageIndex } from '../../../app/Services/AgentLineageIndex';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';
import { AgentTaskActivityProjector } from '../../../app/Services/AgentTaskActivityProjector';
import { CheckAgentJobsWorker } from '../../../tools/agents/check_agent_jobs';

const task = (threadId: string, agentId = 'worker'): AgentJobTask => ({ agentId, label: agentId, prompt: 'work', status: 'running', threadId });
const job = (jobId: string, parentThreadId: string, tasks: AgentJobTask[], createdAt: number, parentAgentId = 'sulla'): AgentJob => ({
  jobId, parentThreadId, parentAgentId, tasks, createdAt, status: 'running', finishedAt: null, taskCount: tasks.length, results: [],
});

class FleetStateReader {
  fullReads = 0;
  listReads: Array<[number, boolean, boolean]> = [];
  lineageReadOptions: Array<{ maxStaleMs?: number; includeReports?: boolean } | undefined> = [];
  constructor(private readonly values: AgentJob[]) {}
  async jobs() { this.fullReads++; return this.values; }
  async jobsForProjection() { return this.values; }
  async list(limit = 25, includeFinished = true, includeReports = false) { this.listReads.push([limit, includeFinished, includeReports]); return this.values; }
  // Mirrors AgentStateService.descendants(): the lineage of one parent thread, resolved by the real index.
  async descendants(parentThreadId: string, options?: { maxStaleMs?: number; includeReports?: boolean }) {
    this.lineageReadOptions.push(options);
    return new AgentLineageIndex(this.values).descendants(parentThreadId);
  }
  async job(jobId: string) { return this.values.find(value => value.jobId === jobId); }
  async jobForPresentation(jobId: string) { return this.job(jobId); }
}
class FleetTelemetryReader {
  async telemetryForJob() { return {}; }
  async latestTelemetryForJobs() { return {}; }
}
class FleetTitleReader {
  calls: string[][] = [];
  async titlesForThreadIds(ids: string[]) { this.calls.push(ids); return Object.fromEntries(ids.map(id => [id, `Title ${ id }`])); }
}

class CheckAgentJobsHarness extends CheckAgentJobsWorker {
  callValidated(input: unknown) { return this._validatedCall(input); }
}

describe('AgentFleetProjectionService', () => {
  it('exposes a terminal worker last-state checkpoint and branch through check_agent_jobs', async() => {
    // risk: a stopped coding worker leaves the manager unable to inspect the last observed state or work branch.
    const lastState = { capturedAt: 2_000, message: { role: 'assistant', content: 'The second test is still failing.' } };
    const terminalTask = { ...task('terminal-thread'), status: 'stopped' as const, branch: 'fix/worker-stop', lastState };
    const terminalJob = { ...job('terminal-job', 'root-thread', [terminalTask], 1_000), status: 'stopped' as const, finishedAt: 2_000 };
    const fleet = new AgentFleetProjectionService(new FleetStateReader([terminalJob]) as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => 3_000);
    const tool = new CheckAgentJobsHarness(fleet);

    const response = await tool.callValidated({ jobId: 'terminal-job' });
    const view = JSON.parse(response.responseString).tasks[0];

    expect(view).toMatchObject({ branch: 'fix/worker-stop', lastState });
  });

  it('retains returned results in the bounded user-facing fleet list', async() => {
    // risk: check_agent_jobs and the result directory hide contracts that returned but were not consumed.
    const completion = { label: 'worker', status: 'completed' as const, output: 'report text', threadId: 'result-thread', result: { value: 7 } };
    const resultTask = { ...task('result-thread'), status: 'completed' as const, returnedAt: 2_000,
      finishedAt: 2_000, result: { value: 7 }, completion };
    const completed = { ...job('result-job', 'result-root', [resultTask], 1_000), status: 'completed' as const, finishedAt: 2_000 };
    const stateReader = new FleetStateReader([completed]);
    const fleet = new AgentFleetProjectionService(stateReader as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => 3_000);

    const [projected] = await fleet.list({ scope: 'all' });

    expect(projected.tasks[0]).toMatchObject({ result: { value: 7 }, completion });
    expect(stateReader.listReads).toEqual([[25, true, true]]);
  });

  // Story: The per-turn sub-agent directory and the check_agent_jobs list stay fast, while looking up one job by id is always fresh
  // Asked: 2026-12-23 · Source: A14c job-status directory cache, slow-backend follow-ups epic, PR #4543
  // Catches: presentation list reads losing the 5 s stale bound (a lineage query every turn), or by-id reads becoming stale
  it('lets presentation lists reuse a 5 s lineage snapshot but keeps plain lists and by-id reads strict', async() => {
    const running = job('stale-job', 'stale-root', [task('stale-thread')], 1_000);
    const stateReader = new FleetStateReader([running]);
    const fleet = new AgentFleetProjectionService(stateReader as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => 3_000);

    await fleet.list({ scope: 'mine', callerThreadId: 'stale-root', presentation: true });
    expect(stateReader.lineageReadOptions.at(-1)?.maxStaleMs).toBe(5_000);

    await fleet.list({ scope: 'mine', callerThreadId: 'stale-root' });
    expect(stateReader.lineageReadOptions.at(-1)?.maxStaleMs).toBeUndefined();

    stateReader.lineageReadOptions.length = 0;
    await fleet.job('stale-job');
    expect(stateReader.lineageReadOptions.every(options => options?.maxStaleMs === undefined)).toBe(true);
  });

  it('isolates recursive descendants by calling thread and enriches every job and task from one bulk title read', async() => {
    // risk: policy / cross-chat data exposure
    const values = [
      job('a-manager', 'root-a', [task('a-unused'), task('a-manager-thread', 'manager')], 1),
      job('a-worker', 'a-manager-thread', [task('a-worker-thread')], 2, 'manager'),
      job('a-grandchild', 'a-worker-thread', [task('a-grandchild-thread')], 3, 'worker'),
      job('b-manager', 'root-b', [task('b-manager-thread', 'manager')], 4),
      job('b-worker', 'b-manager-thread', [task('b-worker-thread')], 5, 'manager'),
    ];
    const titles = new FleetTitleReader();
    const stateReader = new FleetStateReader(values);
    const fleet = new AgentFleetProjectionService(stateReader as any, new FleetTelemetryReader(), titles as any, () => 10_000);

    const mine = await fleet.list({ scope: 'mine', callerThreadId: 'root-a' });
    expect(mine.map(value => value.jobId)).toEqual(['a-grandchild', 'a-worker', 'a-manager']);
    expect(mine.some(value => String(value.jobId).startsWith('b-'))).toBe(false);
    expect(mine[1]).toMatchObject({ parentThreadId: 'a-manager-thread', parentAgentId: 'manager', parentJobId: 'a-manager', parentTaskIndex: 1, rootThreadId: 'root-a', rootChatTitle: 'Title root-a' });
    expect((mine[1].tasks as any[])[0]).toMatchObject({ parentJobId: 'a-manager', parentTaskIndex: 1, rootThreadId: 'root-a', rootChatTitle: 'Title root-a' });
    expect(titles.calls).toEqual([['root-a']]);

    const all = await fleet.list({ scope: 'all' });
    expect(all.map(value => value.jobId)).toEqual([...values].reverse().map(value => value.jobId));
    expect(titles.calls[1].sort()).toEqual(['root-a', 'root-b']);
    expect(stateReader.fullReads).toBe(0);
    expect(stateReader.listReads).toEqual([[25, true, true]]);
    expect(stateReader.lineageReadOptions).toEqual([{ includeReports: true }]);
  });

  it('bounds malformed orphan and cyclic ancestry without leaking unrelated jobs', () => {
    // risk: corrupt lineage hangs a fleet read or broadens ownership scope
    const orphan = job('orphan', 'missing-thread', [task('orphan-thread')], 1);
    const first = job('cycle-a', 'cycle-b-thread', [task('cycle-a-thread')], 2);
    const second = job('cycle-b', 'cycle-a-thread', [task('cycle-b-thread')], 3);
    const index = new AgentLineageIndex([orphan, first, second]);
    expect(index.lineage(orphan)).toEqual({ parentJobId: null, parentTaskIndex: null, rootThreadId: 'missing-thread' });
    expect(index.lineage(first).rootThreadId).toBeTruthy();
    expect(index.descendants('missing-thread').map(value => value.jobId)).toEqual(['orphan']);
    expect(index.descendants('unrelated')).toEqual([]);
  });

  it('projects task-scoped model activity instead of an old check-in or sibling activity', async() => {
    // risk: check_agent_jobs and its tree/directory consumers call active work quiet or credit the wrong sibling
    const values = [job('active', 'root', [task('fresh'), task('quiet')], 100_000)];
    const telemetry = new FleetTelemetryReader();
    telemetry.latestTelemetryForJobs = async() => ({ active: {
      0: { latestCheckin: { step: 'old', summary: 'old', blockers: [], filesTouched: [], createdAt: 100_000 }, checkins: [], undeliveredMessages: 0 },
      1: { latestCheckin: { step: 'old', summary: 'old', blockers: [], filesTouched: [], createdAt: 100_000 }, checkins: [], undeliveredMessages: 0 },
    } });
    const activity = new AgentTaskActivityProjector({ lastActivityAt: key => key === 'active#0' ? 990_000 : undefined }, () => 1_000_000);
    const fleet = new AgentFleetProjectionService(new FleetStateReader(values) as any, telemetry, new FleetTitleReader() as any, () => 1_000_000, undefined, activity);

    const [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks.map(value => ({ state: value.state, lastActivityAt: value.lastActivityAt }))).toEqual([
      { state: 'working', lastActivityAt: new Date(990_000).toISOString() },
      { state: 'quiet', lastActivityAt: new Date(100_000).toISOString() },
    ]);
  });
});

describe('AgentFleetProjectionService open review items', () => {
  it('lists open and acknowledged items only on the task that owns them, never closed ones', async() => {
    // risk: manager sees another worker's obligations or a closed item and closes or routes work to the wrong task
    const values = [job('review-job', 'root', [task('t0'), task('t1')], 1)];
    const reviews = {
      async openReviewItemsForTasks(ids: string[]) {
        expect(ids).toEqual(['review-job']);
        return { 'review-job': [
          { jobId: 'review-job', taskIndex: 1, id: 'R1', text: 'fix nil check', status: 'open' },
          { jobId: 'review-job', taskIndex: 0, id: 'R2', text: 'add test', status: 'acknowledged' },
          { jobId: 'review-job', taskIndex: 0, id: 'R3', text: 'already fixed', status: 'closed' },
        ] };
      },
    };
    const fleet = new AgentFleetProjectionService(new FleetStateReader(values) as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => 10_000, undefined, undefined, reviews as any);

    const [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect((projected.tasks[0] as any).openReviewItems).toEqual([{ id: 'R2', text: 'add test', status: 'acknowledged' }]);
    expect((projected.tasks[1] as any).openReviewItems).toEqual([{ id: 'R1', text: 'fix nil check', status: 'open' }]);
  });

  it('gives every task an empty open-items list when the reader has no rows', async() => {
    // risk: a missing key makes consumers treat unknown state as "nothing owed" by accident
    const values = [job('clean-job', 'root', [task('t0')], 1)];
    const fleet = new AgentFleetProjectionService(new FleetStateReader(values) as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => 10_000, undefined, undefined, { openReviewItemsForTasks: async() => ({}) } as any);

    const [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect((projected.tasks[0] as any).openReviewItems).toEqual([]);
  });

  it('derives Blocked from the latest check-in until a parent message reaches the task', async() => {
    // risk: supervision liveness — a reported blocker stays visible until a parent response is delivered, without creating a decision card.
    const values = [job('decision-job', 'root', [task('decision-thread')], 100_000)];
    const telemetry = new FleetTelemetryReader();
    const latest = { 'decision-job': {
      0: { latestCheckin: { step: 'blocked', summary: 'waiting', blockers: ['stale blocker'], filesTouched: [], createdAt: 100_000 },
        checkins: [], undeliveredMessages: 0, lastMessageDeliveredAt: null as number | null },
    } };
    telemetry.latestTelemetryForJobs = async() => latest;
    const fleet = new AgentFleetProjectionService(new FleetStateReader(values) as any, telemetry, new FleetTitleReader() as any,
      () => 100_000);

    let [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks[0].state).toBe('blocked');

    latest['decision-job'][0].lastMessageDeliveredAt = 110_000;
    [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks[0].state).toBe('working');

    values[0].tasks[0].status = 'completed';
    [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks[0].state).toBe('done');
  });
});

describe('check_agent_jobs stall evidence', () => {
  it('returns the durable diagnostic from the detailed job/task projection', async() => {
    // risk: the service records why a worker stalled but its parent cannot inspect the evidence
    const evidence = {
      recordedAt: '2026-11-26T05:00:00.000Z', provider: 'codex' as const, jobId: 'stalled-job', taskIndex: 0, threadId: 'stalled-thread',
      events: [{ timestamp: '2026-11-26T04:59:00.000Z', type: 'item.started' }], toolsInFlight: [{ name: 'command_execution', startedAt: '2026-11-26T04:58:00.000Z' }],
      child: { pid: 72, providerPid: 91, alive: true, exitCode: null, signal: null }, stderrTail: 'provider stream closed', lastProviderRetry: null,
      promptLength: 256, processRssBytes: 1048576, cgroupMemory: { currentBytes: 4096, maxBytes: 8192 },
      suspendMarks: { lastSuspendAt: null, lastResumeAt: null }, appStartedAt: '2026-11-26T04:00:00.000Z',
    };
    const stalled = { ...job('stalled-job', 'parent-thread', [task('stalled-thread')], 1), tasks: [{ ...task('stalled-thread'), cliStallEvidence: evidence }] };
    const fleet = new AgentFleetProjectionService(new FleetStateReader([stalled]) as any, new FleetTelemetryReader(), new FleetTitleReader() as any, () => 10_000);
    const checked = await new CheckAgentJobsHarness(fleet).callValidated({ jobId: 'stalled-job' });

    expect(JSON.parse(checked.responseString).tasks[0].cliStallEvidence).toEqual(evidence);
  });

  it('isolates detached children of a reused completed delegated chat from the old root lineage', () => {
    // risk: a reused completed delegated chat leaks new children into the historical root or inherits the finished parent job.
    const oldOwner: AgentJob = { ...job('old-owner', 'old-root', [{ ...task('reused-tab'), status: 'completed' }], 100), status: 'completed', finishedAt: 200 };
    const detachedChild: AgentJob = { ...job('detached-child', 'reused-tab', [task('child-tab')], 300), parentJobDetached: true };
    const grandchild: AgentJob = job('detached-grandchild', 'child-tab', [task('grandchild-tab')], 400);
    const index = new AgentLineageIndex([oldOwner, detachedChild, grandchild]);

    expect(index.lineage(detachedChild)).toEqual({ parentJobId: null, parentTaskIndex: null, rootThreadId: 'reused-tab' });
    expect(index.lineage(grandchild)).toEqual({ parentJobId: 'detached-child', parentTaskIndex: 0, rootThreadId: 'reused-tab' });
    expect(index.descendants('reused-tab').map(item => item.jobId)).toEqual(['detached-child', 'detached-grandchild']);
    expect(index.descendants('old-root').map(item => item.jobId)).toEqual(['old-owner']);
  });
});
