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
    expect(index.lineage(orphan)).toEqual({ parentJobId: null, parentTaskIndex: null, rootThreadId: 'missing-thread', depth: 0, valid: true });
    expect(index.lineage(first)).toMatchObject({ rootThreadId: null, valid: false });
    expect(index.descendants('missing-thread').map(value => value.jobId)).toEqual(['orphan']);
    expect(index.descendants('unrelated')).toEqual([]);
  });

  it('uses the exact validated task key when a thread is reused and never falls back from stale bindings', () => {
    // risk: hierarchy disclosure or actions are attributed to an older unrelated task sharing a thread id
    const older = job('older-owner', 'other-root', [task('shared-thread')], 1);
    const intended = { ...job('intended-owner', 'root', [task('other-thread'), task('shared-thread')], 2), parentIdentityState: 'unbound' as const };
    const child = { ...job('child', 'shared-thread', [task('child-thread')], 3), parentJobId: intended.jobId,
      parentTaskIndex: 1, parentIdentityThreadId: 'shared-thread', parentIdentityState: 'validated' as const };
    const grandchild = { ...job('grandchild', 'child-thread', [task('grandchild-thread')], 4), parentJobId: child.jobId,
      parentTaskIndex: 0, parentIdentityThreadId: 'child-thread', parentIdentityState: 'validated' as const };
    const ambiguousLegacyChild = { ...job('legacy-child', 'shared-thread', [task('legacy-child-thread')], 5), parentIdentityState: 'legacy_unbound' as const };
    const index = new AgentLineageIndex([older, intended, child, grandchild, ambiguousLegacyChild]);
    expect(index.lineage(child)).toEqual({ parentJobId: 'intended-owner', parentTaskIndex: 1, rootThreadId: 'root', depth: 1, valid: true });
    expect(index.descendants('shared-thread').map(value => value.jobId)).toEqual(['child', 'grandchild']);

    const wrongIndex = { ...child, parentTaskIndex: 0 };
    const wrongThread = { ...child, parentIdentityThreadId: 'not-the-owner-thread' };
    const wrongParentThread = { ...child, parentThreadId: 'not-the-authenticated-thread' };
    const missingIdentityThread = { ...child, parentIdentityThreadId: null };
    const missingOwner = { ...child, parentJobId: 'missing-owner' };
    const stale = { ...child, parentIdentityState: 'invalid' as const };
    const invalid = new AgentLineageIndex([older, intended, wrongIndex, wrongThread, missingOwner, stale]);
    const wrongParentThreadIndex = new AgentLineageIndex([older, intended, wrongParentThread]);
    expect(wrongParentThreadIndex.lineage(wrongParentThread)).toMatchObject({ rootThreadId: null, valid: false });
    for (const candidate of [wrongIndex, wrongThread, missingOwner, stale]) {
      expect(invalid.lineage(candidate)).toMatchObject({ parentJobId: null, parentTaskIndex: null, rootThreadId: null, valid: false });
    }
    expect(new AgentLineageIndex([older, intended, missingIdentityThread]).lineage(missingIdentityThread))
      .toMatchObject({ rootThreadId: null, valid: false });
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

  it('derives Blocked only from an open durable blocker decision, and clears it when the decision is answered', async() => {
    // risk: inaccurate supervision — stale check-in text must not leave a cleared task blocked, and an open decision must not be hidden.
    const values = [job('decision-job', 'root', [task('decision-thread')], 100_000)];
    const telemetry = new FleetTelemetryReader();
    telemetry.latestTelemetryForJobs = async() => ({ 'decision-job': {
      0: { latestCheckin: { step: 'blocked', summary: 'waiting', blockers: ['stale blocker'], filesTouched: [], createdAt: 100_000 },
        checkins: [], undeliveredMessages: 0, lastMessageDeliveredAt: null },
    } });
    let open = new Set<string>();
    const decisionReader = { openBlockerTaskKeys: async() => open };
    const fleet = new AgentFleetProjectionService(new FleetStateReader(values) as any, telemetry, new FleetTitleReader() as any,
      () => 100_000, undefined, undefined, undefined, decisionReader as any);

    let [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks[0].state).toBe('working');
    open = new Set(['decision-job#0']);
    [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks[0].state).toBe('blocked');
    values[0].tasks[0].status = 'completed';
    [projected] = await fleet.list({ scope: 'mine', callerThreadId: 'root' });
    expect(projected.tasks[0].state).toBe('blocked');
    open = new Set();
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
});
