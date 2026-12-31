// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Epic B "Chats keep their Sulla tools after a reset" (Jonathon, 2026-12-26), ACCEPTANCE R3:
// a spawned job whose container is gone shows stranded/stopped (not "running"), tab jobs
// included; a parked job is never flagged; the stranded result carries its branch so it
// can be resumed; stopping a stranded job works. Drives the real AgentLivenessReconciler,
// AgentStateService and JobStopService on an in-memory job store and a fixed clock; the
// container, tab-runtime and lifecycle probes are the only fakes.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

import { ActiveContainerRecoveryRegistry } from '../../../app/Services/ActiveContainerRecoveryRegistry';
import { AgentLivenessReconciler, type AgentLivenessProbe } from '../../../app/Services/AgentLivenessReconciler';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import { AgentTaskActivityProjector } from '../../../app/Services/AgentTaskActivityProjector';
import { JobRuntimeRegistry } from '../../../app/Services/JobRuntimeRegistry';
import { JobStopService } from '../../../app/Services/JobStopService';
import { TabRuntimeOwnershipProbe } from '../../../app/Services/TabRuntimeOwnershipProbe';
import { StopPrincipal } from '../../../app/ValueObjects/StopPrincipal';
import { RunActivityTracker } from '../../../services/RunActivity';
import { RunToolTracker } from '../../../services/RunToolTracker';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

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

/** What the reconciler can observe about each task's runtime, keyed by thread. */
interface World {
  container: Record<string, boolean | undefined>;
  lifecycle: Record<string, boolean | undefined>;
  /** Threads with an open chat tab, as the renderer reports them; undefined = no window has reported yet. */
  openTabs?: Set<string>;
  /** Threads waiting on an open decision card or the human. */
  decisions: Set<string>;
  /** Threads with a graph live in this process (a turn recovering its container in place). */
  graphs: Set<string>;
}

class Fleet {
  now = 0;
  readonly world: World = { container: {}, lifecycle: {}, decisions: new Set(), graphs: new Set() };
  readonly store: InMemoryJobStore;
  readonly states: AgentStateService;
  readonly recoveries = new ActiveContainerRecoveryRegistry();
  readonly log = { warn: vi.fn() };
  readonly activity: RunActivityTracker;
  private readonly reconciler: AgentLivenessReconciler;

  constructor(jobs: AgentJob[]) {
    this.store = new InMemoryJobStore(jobs);
    this.states = new AgentStateService(this.store, { jobs: new Map() }, () => this.now);
    const tools = new RunToolTracker(() => this.now);
    const activity = this.activity = new RunActivityTracker({ acquire: () => {}, release: () => {} }, tools, () => this.now);
    // The real tab-ownership rules, fed by the renderer's open-tab report; no graph, runner or child owns any thread here.
    const tabs = new TabRuntimeOwnershipProbe({
      hasLiveGraph:       () => false,
      isExecutionOwned:   () => false,
      hasOpenTabView:     () => false,
      hasTabSnapshots:    () => this.world.openTabs !== undefined,
      hasOpenTabSnapshot: threadId => this.world.openTabs?.has(threadId) ?? false,
      openChildren:       async() => 0,
    });
    const probe: AgentLivenessProbe = {
      graph:              task => this.world.graphs.has(task.threadId!),
      container:          async task => this.world.container[task.threadId!],
      lastCheckin:        async() => null,
      lifecycle:          task => this.world.lifecycle[task.threadId!],
      tabRuntime:         task => tabs.hasLiveRuntime(task),
      waitingForDecision: task => this.world.decisions.has(task.threadId!),
    };
    this.reconciler = new AgentLivenessReconciler(this.states, probe, new AgentTaskActivityProjector(activity, () => this.now),
      () => this.now, { quietAfterMs: 5 * MINUTE, lostAfterMs: 2 * HOUR }, undefined, undefined, undefined, undefined,
      this.recoveries, undefined, this.log);
  }

  at(ms: number): this { this.now = ms; return this }
  sweep(): Promise<number> { return this.reconciler.reconcile() }
  task(jobId: string, taskIndex = 0): AgentJobTask { return this.store.durable.get(jobId)!.tasks[taskIndex] }
}

const task = (threadId: string, overrides: Partial<AgentJobTask> = {}): AgentJobTask => ({
  agentId: 'codex-luna-worker', label: 'Worker', prompt: 'work', status: 'running', startedAt: 0, threadId,
  runLocation: 'container', ...overrides,
} as AgentJobTask);
const job = (jobId: string, tasks: AgentJobTask[], visibility: 'hidden' | 'tab' = 'hidden'): AgentJob => ({
  jobId, status: 'running', createdAt: 0, finishedAt: null, taskCount: tasks.length, results: [], tasks, visibility,
});
const isStranded = (t: AgentJobTask) => t.status !== 'running' && String(t.summary ?? '').startsWith('lost:');

// Story: A parent checking a spawned worker whose container went away sees it stranded (not "running") and can resume it from its pushed branch
// Asked: 2026-12-26 · Source: Feature Brief "Chats keep their Sulla tools after a reset", ACCEPTANCE R3 (+ break-it "VM reboot with Desktop up")
// Catches: a worker with no container staying "running" for 2 h, or a stranded result without the branch/followUpOf needed to resume
describe('R3 stranded spawned jobs', () => {
  it('flags a hidden worker stranded on the sweep after its container disappears, with a resumable result', async() => {
    const fleet = new Fleet([job('job-hidden', [task('worker-1', { branch: 'fix/b-stranded-jobs', workspaceRepo: 'praxeic/sulla-desktop' })])]);
    fleet.world.container['worker-1'] = true;
    expect(await fleet.at(2 * MINUTE).sweep()).toBe(0);
    expect(fleet.task('job-hidden').status).toBe('running');

    fleet.world.container['worker-1'] = false; // VM rebooted; Desktop and the job row stayed up
    expect(await fleet.at(3 * MINUTE).sweep()).toBe(1);

    const stranded = fleet.task('job-hidden');
    expect(isStranded(stranded)).toBe(true);
    expect(stranded.result).toMatchObject({ stranded: true, branch: 'fix/b-stranded-jobs', followUpOf: { jobId: 'job-hidden', taskIndex: 0 } });
    // The diagnostic line names the job and branch but carries no pass material.
    expect(String(fleet.log.warn.mock.calls.at(-1)?.[0])).toContain('job-hidden#0');
  });

  it('flags a worker whose lifecycle is no longer live (CLI revoked) even while its container runs', async() => {
    const fleet = new Fleet([job('job-revoked', [task('worker-2')])]);
    fleet.world.container['worker-2'] = true;
    fleet.world.lifecycle['worker-2'] = false;
    expect(await fleet.at(3 * MINUTE).sweep()).toBe(1);
    expect(isStranded(fleet.task('job-revoked'))).toBe(true);
  });

  it('flags a tab job stranded once no live tab runtime owns it and its container is gone', async() => {
    const fleet = new Fleet([job('job-tab', [task('tab-lead', { visibility: 'tab' })], 'tab')]);
    fleet.world.container['tab-lead'] = true;
    await fleet.at(2 * MINUTE).sweep();
    fleet.world.container['tab-lead'] = false;
    fleet.world.openTabs = new Set(); // the renderer reported its tabs and this thread's tab is closed
    expect(await fleet.at(3 * MINUTE).sweep()).toBe(1);
    expect(isStranded(fleet.task('job-tab'))).toBe(true);
  });

  // Story: An idle tab lead whose container the 30-minute idle timer reaped is still a live chat, not a lost job
  // Asked: 2026-12-26 · Source: ACCEPTANCE R3; manager review ask (b)
  // Catches: the stranded sweep failing every open-but-idle tab lead after its container is reaped
  it('(b) never flags an idle tab lead whose container was reaped while its tab is open', async() => {
    const fleet = new Fleet([job('job-tab-open', [task('tab-open', { visibility: 'tab' })], 'tab')]);
    fleet.world.container['tab-open'] = true;
    await fleet.at(2 * MINUTE).sweep();
    fleet.world.container['tab-open'] = false; // the 30-minute idle timer reaped it; the next message rebuilds it
    fleet.world.openTabs = new Set(['tab-open']);

    for (const at of [40 * MINUTE, 3 * HOUR, 30 * HOUR]) expect(await fleet.at(at).sweep()).toBe(0);
    expect(fleet.task('job-tab-open').status).toBe('running');
  });

  it('(b) fails closed: no tab is flagged before any window has reported its open tabs (app just restarted)', async() => {
    const fleet = new Fleet([job('job-tab-unknown', [task('tab-unknown', { visibility: 'tab', workspaceMode: 'sandboxed' })], 'tab')]);
    fleet.world.container['tab-unknown'] = false;
    for (const at of [5 * MINUTE, 3 * HOUR]) expect(await fleet.at(at).sweep()).toBe(0);
    expect(fleet.task('job-tab-unknown').status).toBe('running');
  });

  // Story: A worker that is blocked or waiting on a decision card is waiting for the human, not lost
  // Asked: 2026-12-26 · Source: ACCEPTANCE R3 (manager direction 2026-12-26, Fix B round 2)
  // Catches: a worker waiting on Jonathon's decision being failed as stranded because its container went idle
  it('never flags a blocked worker or one waiting on a pending decision', async() => {
    const fleet = new Fleet([
      job('job-blocked', [task('blocked', { status: 'blocked', workspaceMode: 'sandboxed' })]),
      job('job-decision', [task('decision', { workspaceMode: 'sandboxed' })]),
    ]);
    fleet.world.container.blocked = false;
    fleet.world.container.decision = false;
    fleet.world.decisions.add('decision');
    for (const at of [5 * MINUTE, 3 * HOUR]) expect(await fleet.at(at).sweep()).toBe(0);
    expect(fleet.task('job-blocked').status).toBe('blocked');
    expect(fleet.task('job-decision').status).toBe('running');
  });

  // Story: A worker parked on agents/wait is dormant on purpose and is never flagged stranded, even with no container
  // Asked: 2026-12-26 · Source: ACCEPTANCE R3 (manager brief: parked job with future wakeAt is NOT flagged)
  // Catches: the sweep failing a parked or waiting worker because its container is gone while it sleeps
  it('never flags a parked worker or one waiting for a future wake', async() => {
    const fleet = new Fleet([
      job('job-parked', [task('parked', { status: 'parked', workspaceMode: 'sandboxed' })]),
      job('job-waiting', [task('waiting', { wakeAt: 10 * HOUR, workspaceMode: 'sandboxed' })]),
    ]);
    fleet.world.container.parked = false;
    fleet.world.container.waiting = false;
    for (const at of [5 * MINUTE, 3 * HOUR, 9 * HOUR]) expect(await fleet.at(at).sweep()).toBe(0);
    expect(fleet.task('job-parked').status).toBe('parked');
    expect(fleet.task('job-waiting').status).toBe('running');
  });

  // Story: A parked worker that wakes and is still booting its new container is not flagged lost in that window
  // Asked: 2026-12-26 · Source: ACCEPTANCE R3; manager review ask (c)
  // Catches: the wake/boot race where status flips to running before the new container exists and the sweep fails the task
  it('(c) does not flag a woken worker while its new container boots, and still flags it if the boot never lands', async() => {
    const fleet = new Fleet([job('job-wake', [task('waking', { status: 'parked', wakeAt: 10 * MINUTE, workspaceMode: 'sandboxed' })])]);
    fleet.world.container.waking = true;
    await fleet.at(MINUTE).sweep();
    fleet.world.container.waking = false; // its container went idle while parked

    // The wake turn holds the boot tracker, flips the task to running, then starts the new container.
    const release = fleet.recoveries.begin('waking');
    const row = fleet.store.durable.get('job-wake')!;
    row.tasks[0] = { ...row.tasks[0], status: 'running', wakeAt: undefined };
    try {
      expect(await fleet.at(11 * MINUTE).sweep()).toBe(0);
      expect(fleet.task('job-wake').status).toBe('running');
    } finally { release() }

    // Control: with no boot in flight and still no container, it is stranded.
    expect(await fleet.at(12 * MINUTE).sweep()).toBe(1);
    expect(isStranded(fleet.task('job-wake'))).toBe(true);
  });

  // Story: The parent can stop a stranded job and it ends as stopped
  // Asked: 2026-12-26 · Source: ACCEPTANCE R3 + break-it "parent stops a stranded job"
  // Catches: stop refusing a stranded job as "already finished", leaving it stuck in an error state
  // Story: A chat or worker whose container died mid-turn and is being recovered in place is never failed as "lost" by the sweep
  // Asked: 2026-12-26 · Source: Opus review of PR #4669 (manager brief 2026-12-26: StrandedTaskPolicy never flags hasLiveGraph or recent RunActivity)
  // Catches: the sweep racing an in-place recovery and marking a working task stranded before the recovery takes its hold
  it('does not flag a task with a live graph or recent run activity, and flags it once both are gone', async() => {
    const fleet = new Fleet([job('job-recovering', [task('worker-r')])]);
    fleet.world.container['worker-r'] = false;

    fleet.world.graphs.add('worker-r');
    expect(await fleet.at(3 * MINUTE).sweep()).toBe(0);
    expect(fleet.task('job-recovering').status).toBe('running');

    fleet.world.graphs.delete('worker-r');
    fleet.at(3 * MINUTE).activity.recordAction('job-recovering#0', 'request_start'); // the runner just made a model call
    expect(await fleet.at(4 * MINUTE).sweep()).toBe(0);
    expect(fleet.task('job-recovering').status).toBe('running');

    expect(await fleet.at(10 * MINUTE).sweep()).toBe(1); // activity is older than the quiet window now
    expect(isStranded(fleet.task('job-recovering'))).toBe(true);
  });

  it('stops a stranded job', async() => {
    const fleet = new Fleet([job('job-stop', [task('worker-stop')])]);
    fleet.world.container['worker-stop'] = true;
    await fleet.at(2 * MINUTE).sweep();
    fleet.world.container['worker-stop'] = false;
    expect(await fleet.at(3 * MINUTE).sweep()).toBe(1);

    const stops = new JobStopService(fleet.states, new JobRuntimeRegistry(), { now: () => new Date(fleet.now) } as never, {} as never);
    expect(await stops.stopTask('job-stop', 0, StopPrincipal.human(), 'parent stopped stranded worker')).toBe('stopped');
    expect(fleet.task('job-stop').status).toBe('stopped');
  });
});

// Story: A link drop does not mark the job on the other Mac lost; silence alone never sweeps a mirror
// Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
// Catches: the 2 h liveness sweep declaring a remote job dead because this Mac has no runner for it
describe('remote mirrors and the liveness sweep', () => {
  it('leaves a silent mirror of a remote job running', async() => {
    const fleet = new Fleet([job('mirror', [task('remote-thread', {
      runLocation: 'remote', remote: { deviceId: 'E', requestId: 'req-1' },
    } as Partial<AgentJobTask>)])]);

    await fleet.at(1 * MINUTE).sweep();
    await fleet.at(30 * HOUR).sweep();

    expect(fleet.task('mirror').status).toBe('running');
  });
});
