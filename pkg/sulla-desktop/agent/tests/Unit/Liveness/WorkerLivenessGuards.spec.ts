// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Jonathon's rule: long tool calls and human-approval waits never get a worker
 * killed, stalled out, retried or marked dead. After #3042 removed the
 * silence-based dead-run watcher, the job-level path that can still end a
 * worker's task is the AgentLivenessReconciler lost sweep, fed by the same
 * RunActivity / RunToolTracker telemetry that BaseNode and ToolExecutor write
 * through TurnToolActivity. The CLI path ends a run through RunLivenessClock
 * and CliStallRecoveryPolicy. These specs drive those real classes on an
 * injected clock.
 *
 * Every reconciler probe here reports "no live graph and no container": the
 * worst case, where only activity telemetry and the liveness policy protect a
 * task. Each guard has a control assertion showing the same harness does mark
 * genuinely silent work lost, so a guard cannot pass on a broken harness.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

import { AgentLivenessReconciler, type ReturnedTaskSettler } from '../../../app/Services/AgentLivenessReconciler';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { AgentTaskActivityProjector } from '../../../app/Services/AgentTaskActivityProjector';
import { ClaudeToolEventTracker } from '../../../languagemodels/claudeToolEvents';
import { CliStallRecoveryPolicy } from '../../../languagemodels/CliStallRecoveryPolicy';
import { RunActivityTracker } from '../../../services/RunActivity';
import { LONG_TOOL_CEILING_MS, RunLivenessClock } from '../../../services/RunLivenessClock';
import { RunToolTracker } from '../../../services/RunToolTracker';
import { ReturnedTaskSettlement, type ReturnedTaskSettlementPorts } from '../../../services/ReturnedTaskSettlement';
import { TurnToolActivity } from '../../../services/TurnToolActivity';
import type { AgentJob, AgentJobResult, AgentJobTask } from '../../../tools/agents/jobRegistry';

const MINUTE = 60_000;

/** Durable job rows in memory; the CAS accepts every write, so only liveness rules decide. */
class InMemoryJobStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)) }
  async allJobs(): Promise<AgentJob[]> { return [...this.durable.values()].map(job => structuredClone(job)) }
  async job(jobId: string): Promise<AgentJob | undefined> { const job = this.durable.get(jobId); return job ? structuredClone(job) : undefined }
  async jobsForList(): Promise<AgentJob[]> { return this.allJobs() }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)) }
  async replaceState(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)) }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> { const job = this.durable.get(jobId); return job ? [structuredClone(job)] : [] }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> { this.durable.set(job.jobId, structuredClone(job)); return true }
}

/** One worker fleet on a controllable clock, wired the way main/agentsIpc.ts wires the lost sweep. */
class WorkerFleet {
  now = 0;
  readonly tools = new RunToolTracker(() => this.now);
  readonly activity = new RunActivityTracker({ acquire: () => {}, release: () => {} }, this.tools, () => this.now);
  readonly store: InMemoryJobStore;
  private readonly reconciler: AgentLivenessReconciler;

  constructor(jobs: AgentJob[], sweep: { quietAfterMs: number; lostAfterMs: number }, returnedTasks?: ReturnedTaskSettler) {
    this.store = new InMemoryJobStore(jobs);
    const states = new AgentStateService(this.store, { jobs: new Map() }, () => this.now);
    const projector = new AgentTaskActivityProjector(this.activity, () => this.now);
    this.reconciler = new AgentLivenessReconciler(states, { graph: () => false, container: async() => false, lastCheckin: async() => null },
      projector, () => this.now, sweep, undefined, undefined, returnedTasks);
  }

  /** Metadata a task's graph carries: its job key, then its own task key. */
  static taskMetadata(jobId: string, taskIndex: number): { activityKeys: string[] } {
    return { activityKeys: [jobId, `${ jobId }#${ taskIndex }`] };
  }

  /** A provider/in-process turn for one task, using the same tracker BaseNode and ToolExecutor use. */
  turn(metadata: { activityKeys: string[] }): TurnToolActivity {
    return new TurnToolActivity(metadata, this.tools, this.activity);
  }

  at(ms: number): this { this.now = ms; return this }

  async sweep(): Promise<number> { return this.reconciler.reconcile() }

  status(jobId: string, taskIndex = 0): string | undefined { return this.store.durable.get(jobId)?.tasks[taskIndex]?.status }
}

const task = (overrides: Partial<AgentJobTask> = {}): AgentJobTask => ({
  agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', startedAt: 0, ...overrides,
});
const job = (jobId: string, tasks: AgentJobTask[]): AgentJob => ({
  jobId, status: 'running', createdAt: 0, finishedAt: null, taskCount: tasks.length, results: [], tasks, visibility: 'hidden',
});
/** Stricter than production (2 h): only live activity can keep a task off the lost list. */
const STRICT_SWEEP = { quietAfterMs: 5 * MINUTE, lostAfterMs: 30 * MINUTE };

/**
 * One returned job with an atomic compare-and-set completion, like
 * AgentJobService.recordTaskCompletionOnce inside the per-job mutation queue.
 * Every read and write yields, so racing settlers really interleave.
 */
class ReturnedJobRows {
  readonly delivered: AgentJobResult[][] = [];
  readonly row = job('returned', [task({ returnedAt: 3 * MINUTE, threadId: 'worker-thread' })]);

  ports(): ReturnedTaskSettlementPorts {
    return {
      getJob:                   async() => { await Promise.resolve(); return structuredClone(this.row) },
      liveJobs:                 async() => [structuredClone(this.row)],
      resultFor:                (_task, label, threadId) => ({ label, status: 'completed', output: 'returned output', threadId }),
      recordTaskCompletionOnce: async(_jobId, taskIndex, result) => {
        if (this.row.tasks[taskIndex].completion) return false;
        this.row.tasks[taskIndex] = { ...this.row.tasks[taskIndex], status: 'completed', completion: result };
        await Promise.resolve();
        return true;
      },
      deliver:                  async(_job, results) => { await Promise.resolve(); this.delivered.push(results); return true },
      completeJob:              async() => { this.row.status = 'completed' },
      hasLiveRunner:            () => false,
    };
  }
}

describe('worker liveness guards after the dead-run watcher removal', () => {
  it('C1: does not end a fresh spawn with no check-in when the sweep is configured for one minute', async() => {
    // risk: orchestration liveness — a fresh worker is reaped before its first progress report
    const fleet = new WorkerFleet([job('fresh', [task()])], { quietAfterMs: 30_000, lostAfterMs: MINUTE });
    for (const minute of [1, 2, 9]) {
      expect(await fleet.at(minute * MINUTE).sweep()).toBe(0);
      expect(fleet.status('fresh')).toBe('running');
    }
    // Control: past the ten-minute new-job grace, a task with no activity at all is lost.
    expect(await fleet.at(11 * MINUTE).sweep()).toBe(1);
    expect(fleet.status('fresh')).toBe('error');
  });

  it('C2: keeps a streaming worker with no check-in alive past ten minutes', async() => {
    // risk: orchestration liveness — a live worker streaming tokens was stopped at ~600 s for "no activity"
    const fleet = new WorkerFleet([job('streaming', [task()])], { quietAfterMs: 30_000, lostAfterMs: MINUTE });
    const metadata = WorkerFleet.taskMetadata('streaming', 0);
    fleet.activity.begin('streaming#0');
    for (let half = 1; half <= 30; half++) {
      fleet.at(half * 30_000).activity.touch(metadata); // model tokens and thinking, as BaseNode reports them
      expect(await fleet.sweep()).toBe(0);
    }
    expect(fleet.status('streaming')).toBe('running');
    // Control: the stream stops at 15 minutes. Silence, not age, ends it: the sweep's
    // silence floor is the ten-minute new-job grace, so it is lost ten minutes later.
    expect(await fleet.at(24 * MINUTE).sweep()).toBe(0);
    expect(await fleet.at(25 * MINUTE).sweep()).toBe(1);
  });

  it('C3: counts a long-running tool call as activity while it emits nothing', async() => {
    // risk: orchestration liveness — a worker inside a 45-minute shell command looks silent and is reaped
    const fleet = new WorkerFleet([job('tool', [task()])], STRICT_SWEEP);
    const turn = fleet.turn(WorkerFleet.taskMetadata('tool', 0));
    turn.started('exec-1', 'exec');
    for (const minute of [15, 31, 45]) expect(await fleet.at(minute * MINUTE).sweep()).toBe(0);
    expect(fleet.status('tool')).toBe('running');
    expect(fleet.activity.toolInFlight('tool#0')).toMatchObject({ name: 'exec' });
    turn.finished('exec-1');
    // Control: once the call ends, 30 minutes of silence is lost.
    expect(await fleet.at(45 * MINUTE + STRICT_SWEEP.lostAfterMs).sweep()).toBe(1);
  });

  it('C4: keeps a job alive that sends no chat or check-in but keeps making provider tool calls', async() => {
    // risk: orchestration liveness — busy workers were reaped because tool calls never touched the job clock
    const fleet = new WorkerFleet([job('tools-only', [task()])], STRICT_SWEEP);
    const turn = fleet.turn(WorkerFleet.taskMetadata('tools-only', 0));
    let at = 0;
    for (let call = 0; call < 4; call++) {
      at += 5 * MINUTE;
      fleet.at(at);
      turn.started(`item_${ call }`, 'command_execution');
      // A 40-minute build prints nothing; no chat, no check-in meanwhile. The sweep
      // runs 35 minutes in, past the 30-minute window measured from the call's start.
      expect(await fleet.at(at + 35 * MINUTE).sweep()).toBe(0);
      at += 40 * MINUTE;
      fleet.at(at);
      turn.finished(`item_${ call }`);
    }
    expect(fleet.status('tools-only')).toBe('running');
  });

  it('C5: a parallel task or child agent finishing its own item_3 never frees another task\'s item_3', async() => {
    // risk: orchestration liveness — Codex item ids repeat per process, so one task's item_3 cleared another's 90-minute build
    const fleet = new WorkerFleet([job('parallel', [task(), task()])], STRICT_SWEEP);
    const builder = fleet.turn(WorkerFleet.taskMetadata('parallel', 1));
    builder.started('item_3', 'yarn build');
    const sibling = fleet.turn(WorkerFleet.taskMetadata('parallel', 0));
    // A child agent launched by the builder inherits its keys, as RunActivity.inherit does.
    const child = fleet.turn({ activityKeys: fleet.activity.inherit(WorkerFleet.taskMetadata('parallel', 1), 'child', 'child#0') });
    fleet.at(MINUTE);
    sibling.started('item_3', 'command_execution');
    child.started('item_3', 'command_execution');
    fleet.at(2 * MINUTE);
    sibling.finished('item_3');
    child.finished('item_3');
    sibling.close();
    child.close();
    expect(fleet.activity.toolInFlight('parallel#1')).toMatchObject({ name: 'yarn build' });
    // Control inside the same sweep: the sibling, quiet for 78 minutes after its short call, is lost.
    expect(await fleet.at(80 * MINUTE).sweep()).toBe(1);
    expect(fleet.status('parallel', 0)).toBe('error');
    expect(fleet.status('parallel', 1)).toBe('running');
  });

  it('C6: keeps a worker whose single provider tool runs for 90 minutes working, not lost', async() => {
    // risk: orchestration liveness — a long build is reaped as a dead agent instead of a running tool
    const fleet = new WorkerFleet([job('long-tool', [task()])], STRICT_SWEEP);
    fleet.turn(WorkerFleet.taskMetadata('long-tool', 0)).started('build-1', 'yarn build');
    expect(await fleet.at(90 * MINUTE).sweep()).toBe(0);
    expect(fleet.status('long-tool')).toBe('running');
    // Control: the tool hold ends at the ceiling; a tool silent well past it no longer protects the task.
    expect(await fleet.at(LONG_TOOL_CEILING_MS + STRICT_SWEEP.lostAfterMs + MINUTE).sweep()).toBe(1);
  });

  it('C6 (RunLivenessClock with Claude Code watchdog settings): a 90-minute Bash call is alive, and past the ceiling is hung and not retry-safe', () => {
    // risk: orchestration liveness — the Claude watchdog kills or replays a run blocked on a long build
    // RunLivenessClock-level: the same settings and ClaudeToolEventTracker relay ClaudeCodeService.ts
    // wires (15-minute silence limit, shared tool ceiling); ClaudeCodeService's spawn path is not driven here.
    let now = 0;
    const liveness = new RunLivenessClock(15 * MINUTE, LONG_TOOL_CEILING_MS, () => now);
    const tools = new ClaudeToolEventTracker({
      onToolStarted: event => { liveness.toolStarted(event.toolUseId, event.toolName) },
      onToolEvent:   event => { liveness.toolFinished(event.toolUseId) },
    }, () => now);
    liveness.start();
    tools.noteStart('toolu_build', 'Bash');
    now = 90 * MINUTE;
    expect(liveness.verdict()).toEqual({ kind: 'alive' });
    now = LONG_TOOL_CEILING_MS + MINUTE;
    const verdict = liveness.verdict();
    expect(verdict).toMatchObject({ kind: 'tool_hung', tool: { name: 'Bash' } });
    expect(liveness.describeHungTool()).toBe('tool still running for 121m: Bash');
    // The once-only stall retry never replays a turn with a tool still in flight.
    expect(liveness.toolsInFlight).toBe(1);
    expect(new CliStallRecoveryPolicy().createFault(liveness.describeHungTool(), liveness.toolsInFlight, false))
      .toMatchObject({ kind: 'stall', retrySafe: false, unsafeToFallback: true });
  });

  it('isHumanWaitTool exemption: a human-wait tool in flight past the ceiling still holds the task', async() => {
    // risk: orchestration liveness — a tool that waits on the human is reaped as a hung tool or dead agent
    // (ask_user_question itself returns a receipt at once; this guards the exemption, the real C7 waits are below)
    const fleet = new WorkerFleet([job('approval', [task()])], STRICT_SWEEP);
    const turn = fleet.turn(WorkerFleet.taskMetadata('approval', 0));
    turn.started('approve-1', 'ask_user_question');
    expect(await fleet.at(LONG_TOOL_CEILING_MS + 60 * MINUTE).sweep()).toBe(0);
    expect(fleet.status('approval')).toBe('running');
    turn.finished('approve-1');
    expect(fleet.activity.toolInFlight('approval#0')).toBeUndefined();
  });

  it('isHumanWaitTool exemption (RunLivenessClock, Claude Code settings): an MCP human-wait tool past the ceiling is alive', () => {
    // risk: orchestration liveness — the CLI watchdog kills a run whose tool is waiting on the human
    let now = 0;
    const liveness = new RunLivenessClock(15 * MINUTE, LONG_TOOL_CEILING_MS, () => now);
    liveness.start();
    liveness.toolStarted('toolu_ask', 'mcp__sulla-native__ask_user_question');
    now = LONG_TOOL_CEILING_MS + 60 * MINUTE;
    expect(liveness.verdict()).toEqual({ kind: 'alive' });
    // Control: after the answer arrives, the normal silence limit applies again.
    liveness.toolFinished('toolu_ask');
    now += 15 * MINUTE;
    expect(liveness.verdict()).toMatchObject({ kind: 'silent' });
  });

  it('C7: does not mark lost a task that returned BLOCKED and waits on the human\'s decision', async() => {
    // risk: orchestration liveness — a worker waiting on a decision is rewritten to "lost" after the sweep window
    const fleet = new WorkerFleet([job('decision', [
      task({ status: 'blocked', returnedAt: 5 * MINUTE, finishedAt: 5 * MINUTE }),
      task(), // a sibling still working keeps the job in the live set the sweep reads
    ])], { quietAfterMs: 5 * MINUTE, lostAfterMs: 2 * 60 * MINUTE });
    fleet.activity.begin('decision#1');
    fleet.at(LONG_TOOL_CEILING_MS + 60 * MINUTE).activity.touch(WorkerFleet.taskMetadata('decision', 1));
    expect(await fleet.sweep()).toBe(0);
    expect(fleet.status('decision', 0)).toBe('blocked');
    expect(fleet.status('decision', 1)).toBe('running');
  });

  it('C7: does not mark lost a task that ended with AGENT_BLOCKED (finished, never returned) and waits on the human', async() => {
    // risk: orchestration liveness — the AGENT_BLOCKED wrapper path records finishedAt only, then the sweep calls it lost
    const fleet = new WorkerFleet([job('wrapper-blocked', [
      task({ status: 'blocked', finishedAt: 5 * MINUTE }),
      task(),
    ])], { quietAfterMs: 5 * MINUTE, lostAfterMs: 2 * 60 * MINUTE });
    fleet.activity.begin('wrapper-blocked#1');
    fleet.at(LONG_TOOL_CEILING_MS + 60 * MINUTE).activity.touch(WorkerFleet.taskMetadata('wrapper-blocked', 1));
    expect(await fleet.sweep()).toBe(0);
    expect(fleet.status('wrapper-blocked', 0)).toBe('blocked');
  });

  it('holds an open blocker that is still running a tool, like a running task', async() => {
    // risk: orchestration liveness — a worker that reported a blocker but is mid-build is reaped as silent
    const fleet = new WorkerFleet([job('blocker-busy', [task({ status: 'blocked' })])], STRICT_SWEEP);
    fleet.turn(WorkerFleet.taskMetadata('blocker-busy', 0)).started('build-1', 'yarn build');
    expect(await fleet.at(90 * MINUTE).sweep()).toBe(0);
    expect(fleet.status('blocker-busy')).toBe('blocked');
  });

  it('settles a returned task whose runner, graph and container are gone instead of skipping it forever', async() => {
    // risk: lifecycle — a recorded return_result never reaches the parent and the job never closes
    const delivered: AgentJobResult[][] = [];
    let fleet!: WorkerFleet;
    const settlement = new ReturnedTaskSettlement({
      getJob:               async jobId => fleet.store.job(jobId),
      liveJobs:             async() => fleet.store.allJobs(),
      resultFor:            (_task, label, threadId) => ({ label, status: 'completed', output: 'returned output', threadId }),
      recordTaskCompletionOnce: async(jobId, taskIndex, result) => {
        const current = (await fleet.store.job(jobId))!;
        if (current.tasks[taskIndex].completion) return false;
        current.tasks[taskIndex] = { ...current.tasks[taskIndex], status: 'completed', completion: result, finishedAt: fleet.now };
        await fleet.store.replaceState({ ...current, status: 'completed' });
        return true;
      },
      deliver:              async(_job, results) => { delivered.push(results); return true },
      completeJob:          async() => {},
      hasLiveRunner:        () => false,
    });
    fleet = new WorkerFleet([job('returned', [task({ returnedAt: 3 * MINUTE })])], STRICT_SWEEP, settlement);
    expect(await fleet.at(4 * MINUTE).sweep()).toBe(0);
    expect(fleet.status('returned')).toBe('completed');
    expect(delivered).toEqual([[{ label: 'Worker', status: 'completed', output: 'returned output', threadId: '' }]]);
    // Settled once: a later sweep finds nothing open.
    expect(await fleet.at(5 * MINUTE).sweep()).toBe(0);
    expect(delivered).toHaveLength(1);
  });

  it('delivers a returned task once when the reconciler, a wake turn\'s end and the startup sweep settle it at the same time', async() => {
    // risk: lifecycle — the parent receives the same worker result twice and acts on it twice
    const rows = new ReturnedJobRows();
    const settlement = new ReturnedTaskSettlement(rows.ports());

    const outcomes = await Promise.all([settlement.settle('returned', 0), settlement.settle('returned', 0), settlement.settleStranded()]);

    expect(rows.delivered).toHaveLength(1);
    expect(outcomes).toEqual([true, false, 0]);
    expect(rows.row.status).toBe('completed');
  });

  it('does not deliver when another settler already recorded the completion (compare-and-set)', async() => {
    // risk: lifecycle — two settlers that both saw the return unsettled each deliver it
    const rows = new ReturnedJobRows();
    const first = new ReturnedTaskSettlement(rows.ports());
    const second = new ReturnedTaskSettlement(rows.ports());

    const outcomes = await Promise.all([first.settle('returned', 0), second.settle('returned', 0)]);

    expect(rows.delivered).toHaveLength(1);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
  });
});
