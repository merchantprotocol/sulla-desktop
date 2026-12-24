// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentParentLifecycleNoticeService } from '../../../app/Services/AgentParentLifecycleNoticeService';
import { AgentParentLifecycleStalenessPolicy } from '../../../app/Services/AgentParentLifecycleStalenessPolicy';
import { AgentParentLifecycleWakePolicy } from '../../../app/Services/AgentParentLifecycleWakePolicy';
import { AgentStateService, type AgentStateStore } from '../../../app/Services/AgentStateService';
import type { AgentJob, AgentJobTask } from '../../../tools/agents/jobRegistry';
import { AgentInbox, type AgentInboxClaim, type AgentInboxClaimOptions, type AgentInboxDeliveryPolicy, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxTarget } from '../../../services/AgentInbox';

class MemoryAgentStateStore implements AgentStateStore {
  readonly durable = new Map<string, AgentJob>();
  readonly writes: AgentJob[] = [];

  constructor(jobs: AgentJob[]) { for (const job of jobs) this.durable.set(job.jobId, structuredClone(job)); }
  async allJobs(): Promise<AgentJob[]> { return [...this.durable.values()].map(job => structuredClone(job)); }
  async job(jobId: string): Promise<AgentJob | undefined> {
    const job = this.durable.get(jobId);
    return job ? structuredClone(job) : undefined;
  }
  async jobsForList(limit: number, includeFinished: boolean): Promise<AgentJob[]> {
    const jobs = await this.allJobs();
    const live = jobs.filter(job => ['running', 'parked'].includes(job.status));
    return [...live, ...(includeFinished ? jobs.filter(job => !['running', 'parked'].includes(job.status)).slice(0, limit) : [])];
  }
  async insertJob(job: AgentJob): Promise<void> { this.durable.set(job.jobId, structuredClone(job)); }
  async replaceState(job: AgentJob): Promise<void> {
    const persisted = structuredClone(job);
    this.writes.push(persisted);
    this.durable.set(job.jobId, persisted);
  }
  async cascadeJobs(jobId: string): Promise<AgentJob[]> {
    const job = this.durable.get(jobId);
    return job ? [structuredClone(job)] : [];
  }
  async replaceStateIfActivityUnchanged(job: AgentJob): Promise<boolean> {
    await this.replaceState(job);
    return true;
  }
  async pendingParentLifecycleNoticeJobIds(): Promise<string[]> {
    return [...this.durable.values()].filter(job => job.tasks.some(task => task.parentLifecycleNotices?.length)).map(job => job.jobId);
  }
}

class MemoryAgentInboxRepository implements AgentInboxRepository {
  readonly rows = new Map<string, { entry: AgentInboxEntry; delivered: boolean; owner?: string }>();
  failNextEnqueue = false;
  private enqueueWaiters: Array<(entry: AgentInboxEntry) => void> = [];
  private failureWaiters: Array<() => void> = [];
  private deliveryWaiters: Array<(entry: AgentInboxEntry) => void> = [];

  watchNextEnqueue(): Promise<AgentInboxEntry> { return new Promise(resolve => this.enqueueWaiters.push(resolve)); }
  watchNextFailure(): Promise<void> { return new Promise(resolve => this.failureWaiters.push(resolve)); }
  watchNextDelivered(): Promise<AgentInboxEntry> { return new Promise(resolve => this.deliveryWaiters.push(resolve)); }

  async enqueue(entry: AgentInboxEntry): Promise<boolean> {
    if (this.failNextEnqueue) {
      this.failNextEnqueue = false;
      this.failureWaiters.shift()?.();
      throw new Error('temporary inbox write failure');
    }
    const messageId = entry.envelope.ids.messageId;
    if (this.rows.has(messageId)) return false;
    this.rows.set(messageId, { entry: structuredClone(entry), delivered: false });
    this.enqueueWaiters.shift()?.(entry);
    return true;
  }
  async claim(target: AgentInboxTarget, owner: string, options?: AgentInboxClaimOptions): Promise<AgentInboxClaim> {
    const excludedIds = new Set(options?.excludeMessageIds ?? []);
    const excludedKinds = new Set(options?.excludeKinds ?? []);
    const eligible = [...this.rows.values()].filter(row => {
      if (row.delivered || row.owner || row.entry.target.channel !== target.channel) return false;
      if (target.threadId && row.entry.target.threadId !== target.threadId) return false;
      if (excludedIds.has(row.entry.envelope.ids.messageId)) return false;
      if (options?.lifecycleOnly && row.entry.envelope.ids.parentLifecycleNotice !== true) return false;
      if (excludedKinds.has(row.entry.envelope.kind)) return false;
      return true;
    });
    if (!eligible.length) return { owner, target, entries: [] };
    const firstIsHuman = eligible[0].entry.envelope.kind === 'human';
    const entries: AgentInboxEntry[] = [];
    for (const row of eligible) {
      if ((row.entry.envelope.kind === 'human') !== firstIsHuman) continue;
      row.owner = owner;
      entries.push(row.entry);
    }
    return { owner, target, entries };
  }
  async renew(claim: AgentInboxClaim): Promise<void> {
    for (const entry of claim.entries) if (this.rows.get(entry.envelope.ids.messageId)?.owner !== claim.owner) throw new Error('lost inbox claim');
  }
  async acknowledge(claim: AgentInboxClaim): Promise<void> {
    for (const entry of claim.entries) {
      const row = this.rows.get(entry.envelope.ids.messageId);
      if (row?.owner === claim.owner) {
        row.delivered = true;
        delete row.owner;
        this.deliveryWaiters.shift()?.(entry);
      }
    }
  }
  async acknowledgeIds(target: AgentInboxTarget, messageIds: string[]): Promise<void> {
    for (const messageId of messageIds) {
      const row = this.rows.get(messageId);
      if (row?.entry.target.channel === target.channel && row.entry.target.threadId === target.threadId) {
        row.delivered = true;
        delete row.owner;
        this.deliveryWaiters.shift()?.(row.entry);
      }
    }
  }
  async release(claim: AgentInboxClaim): Promise<void> {
    for (const entry of claim.entries) {
      const row = this.rows.get(entry.envelope.ids.messageId);
      if (row?.owner === claim.owner) delete row.owner;
    }
  }
  async pendingTargets(): Promise<AgentInboxTarget[]> {
    const targets: AgentInboxTarget[] = [];
    for (const row of this.rows.values()) if (!row.delivered && !row.owner
      && !targets.some(target => target.channel === row.entry.target.channel && target.threadId === row.entry.target.threadId)) targets.push(row.entry.target);
    return targets;
  }
  async pendingLifecycleTargets(): Promise<AgentInboxTarget[]> {
    const targets: AgentInboxTarget[] = [];
    for (const row of this.rows.values()) if (!row.delivered && !row.owner && row.entry.envelope.ids.parentLifecycleNotice === true
      && !targets.some(target => target.channel === row.entry.target.channel && target.threadId === row.entry.target.threadId)) targets.push(row.entry.target);
    return targets;
  }
}

class RecordingDelivery implements AgentInboxDeliveryPolicy {
  readonly wakes: Array<{ batch: string; entries: AgentInboxEntry[] }> = [];
  running = false;
  failNextWake = false;
  private wakeWaiters: Array<() => void> = [];
  private failureWaiters: Array<() => void> = [];

  constructor(
    private readonly wakeAllowed?: AgentInboxDeliveryPolicy['canWake'],
    readonly isObsolete?: AgentInboxDeliveryPolicy['isObsolete'],
  ) {}
  isRunning(): boolean { return this.running; }
  canWake(target: AgentInboxTarget, entries: AgentInboxEntry[]): Promise<boolean> | boolean {
    return this.wakeAllowed?.(target, entries) ?? true;
  }
  async wake(_target: AgentInboxTarget, batch: string, entries: AgentInboxEntry[]): Promise<'accepted' | 'deferred' | 'failed'> {
    this.wakes.push({ batch, entries: structuredClone(entries) });
    if (this.failNextWake) {
      this.failNextWake = false;
      this.failureWaiters.shift()?.();
      throw new Error('temporary parent wake failure');
    }
    this.wakeWaiters.shift()?.();
    return 'accepted';
  }
  waitForWake(): Promise<void> { return new Promise(resolve => this.wakeWaiters.push(resolve)); }
  waitForFailure(): Promise<void> { return new Promise(resolve => this.failureWaiters.push(resolve)); }
}

const task = (overrides: Partial<AgentJobTask> = {}): AgentJobTask => ({
  agentId: 'worker', label: 'label contains private data', prompt: 'prompt contains private data', status: 'running',
  startedAt: 1_000, threadId: 'child-thread', ...overrides,
});
const job = (jobId: string, tasks: AgentJobTask[], overrides: Partial<AgentJob> = {}): AgentJob => ({
  jobId, status: 'running', createdAt: 1_000, finishedAt: null, taskCount: tasks.length,
  results: [], tasks, parentChannel: 'sulla-desktop', parentThreadId: 'parent-thread', ...overrides,
});
function stateHarness(jobs: AgentJob[], now = 5_000) {
  const store = new MemoryAgentStateStore(jobs);
  const states = new AgentStateService(store, { jobs: new Map() }, () => now, undefined, undefined, () => `notice-${Math.random()}`);
  return { store, states };
}
function makeInbox(repository: MemoryAgentInboxRepository, delivery: RecordingDelivery): AgentInbox {
  return new AgentInbox(repository, {
    isRunning: () => delivery.isRunning(),
    wake: (target, batch, entries) => delivery.wake(target, batch, entries),
    canWake: (target, entries) => delivery.canWake(target, entries),
    isObsolete: delivery.isObsolete ? (target, entry) => delivery.isObsolete!(target, entry) : undefined,
  }, undefined, 8, 30_000);
}

describe('direct-parent lifecycle notices', () => {
  it('atomically captures a safe structured outbox entry once per real nonprogressing transition', async() => {
    // risk: a durable child state change can be lost between persistence and parent wake, or leak raw user text.
    const original = job('child-job', [task()]);
    const { store, states } = stateHarness([original]);

    await states.transition(original.jobId, 0, { status: 'blocked', waitReason: 'secret-bearing wait text must stay private' });
    const persisted = store.writes.at(-1)!;
    const notice = persisted.tasks[0].parentLifecycleNotices?.[0];

    expect(persisted.tasks[0].status).toBe('blocked');
    expect(notice).toMatchObject({ state: 'blocked', reason: 'blocked', channel: 'sulla-desktop', threadId: 'parent-thread' });
    expect(JSON.stringify(notice)).not.toContain('private data');
    expect(JSON.stringify(notice)).not.toContain('secret-bearing');

    await states.transition(original.jobId, 0, { status: 'blocked', waitReason: 'second secret-bearing wait text' });
    expect((await states.job(original.jobId))?.tasks[0].parentLifecycleNotices).toHaveLength(1);
    expect(JSON.stringify((await states.job(original.jobId))?.tasks[0].parentLifecycleNotices)).not.toContain('secret-bearing');
  });

  it.each([
    ['blocked', 'blocked'], ['error', 'failed'], ['failed', 'failed'], ['stopped', 'stopped'], ['lost', 'lost'],
    ['paused', 'paused'], ['future-status', 'unknown'],
  ])('captures %s through the authoritative mutation path with safe fallback %s', async(status, expected) => {
    // risk: canonical nonprogressing child states must not silently rely on heartbeat polling.
    const { states } = stateHarness([job('child-job', [task()])]);
    await states.transition('child-job', 0, { status: status as AgentJobTask['status'], stopReason: 'raw credential must not enter notice' });
    expect((await states.job('child-job'))?.tasks[0].parentLifecycleNotices?.[0]).toMatchObject({ state: expected, reason: expected });
  });

  it('does not let the job-wide stop delivery marker suppress a stopped-task notice', async() => {
    // risk: stopCascade sets a job-level marker that must not erase task-specific parent notification.
    const { states } = stateHarness([job('child-job', [task()])]);

    await states.stopCascade('child-job', 'human', 'Stopped intentionally');

    expect((await states.job('child-job'))?.tasks[0].parentLifecycleNotices?.[0]).toMatchObject({ state: 'stopped', reason: 'stopped' });
  });

  it('wakes the actual parent inbox immediately with a direct, non-sensitive lifecycle message', async() => {
    // risk: event creation without durable parent delivery strands child failures until unrelated polling.
    const { states } = stateHarness([job('child-job', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();
    const queued = repository.watchNextEnqueue();
    const delivered = repository.watchNextDelivered();

    await states.transition('child-job', 0, { status: 'lost', summary: 'api_key=do-not-copy' });
    const entry = await queued;
    await delivered;

    expect(entry.target).toEqual({ channel: 'sulla-desktop', threadId: 'parent-thread' });
    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0].batch).toContain('lost state');
    expect(delivery.wakes[0].batch).toContain('Reason: lost.');
    expect(delivery.wakes[0].batch).not.toContain('api_key');
    expect(delivery.wakes[0].batch).not.toContain('private data');
    expect(repository.rows.get(entry.envelope.ids.messageId)?.delivered).toBe(true);
    expect((await states.job('child-job'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    service.stop();
  });

  it('gives a stopped task an immediate lifecycle wake that owns any late completion handoff', async() => {
    // risk: a slow abort settlement must not delay the stop notice or race it with a second completion wake.
    const { states } = stateHarness([job('child-job', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();
    const delivered = repository.watchNextDelivered();

    await states.transition('child-job', 0, { status: 'stopped', stoppedBy: 'human', stopReason: 'requested stop' });
    const entry = await delivered;
    const stopped = (await states.job('child-job'))!.tasks[0];

    expect(stopped.parentLifecycleWakeOwner).toBe('lifecycle');
    expect(stopped.parentLifecycleNotices).toBeUndefined(); // The durable inbox now owns the notice.
    expect(entry.envelope.ids.parentLifecycleNotice).toBe(true);
    expect(delivery.wakes).toHaveLength(1);
    expect(repository.rows.get(entry.envelope.ids.messageId)?.delivered).toBe(true);
    service.stop();
  });

  it('batches sibling transitions into one parent wake while preserving a separate message per task', async() => {
    // risk: sibling fan-in must not drop a task notice or start one disconnected parent turn per sibling.
    const { states } = stateHarness([job('child-job', [task({ threadId: 'child-0' }), task({ threadId: 'child-1' })])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();
    const delivered = repository.watchNextDelivered();

    await states.mutateJob('child-job', current => ({ ...current, tasks: current.tasks.map(item => ({ ...item, status: 'blocked' })) }));
    await delivered;

    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0].entries.map(entry => entry.envelope.ids.taskIndex)).toEqual([0, 1]);
    expect([...repository.rows.values()].filter(row => row.delivered)).toHaveLength(2);
    service.stop();
  });

  it('keeps a paused parent notice durably unread and delivers it when the parent resumes', async() => {
    // risk: lifecycle messages must not resurrect a deliberately parked parent, but resume must not lose them.
    const child = job('child-job', [task()], { parentThreadId: 'parent-thread' });
    const parent = job('parent-job', [task({ threadId: 'parent-thread', status: 'parked' })], { status: 'parked', parentThreadId: 'root-thread' });
    const { states } = stateHarness([child, parent]);
    let parentStatus = 'parked';
    const parentPolicy = new AgentParentLifecycleWakePolicy({
      findByTaskThread: async threadId => threadId === 'parent-thread' ? { ...parent, status: parentStatus as AgentJob['status'], tasks: [task({ threadId, status: parentStatus as AgentJobTask['status'] })] } : undefined,
    }, { hasPendingDecision: async() => false });
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery((target, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice)
      ? parentPolicy.canWake(target.threadId!) : true);
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();
    const queued = repository.watchNextEnqueue();

    await states.transition('child-job', 0, { status: 'blocked' });
    const entry = await queued;
    expect(repository.rows.get(entry.envelope.ids.messageId)?.delivered).toBe(false);
    expect(delivery.wakes).toHaveLength(0);

    parentStatus = 'running';
    const delivered = repository.watchNextDelivered();
    await states.transition('parent-job', 0, { status: 'running' });
    await delivered;

    expect(delivery.wakes).toHaveLength(1);
    expect(repository.rows.get(entry.envelope.ids.messageId)?.delivered).toBe(true);
    service.stop();
  });

  it.each(['stopped', 'paused'])('keeps a %s direct parent notice durably unread', async(parentStatus) => {
    // risk: an automated child notice must not resurrect a parent explicitly stopped or paused.
    const child = job('child-job', [task()]);
    const parentJobStatus = parentStatus === 'stopped' ? 'stopped' : 'running';
    const parent = job('parent-job', [task({ threadId: 'parent-thread', status: parentStatus as AgentJobTask['status'] })], { status: parentJobStatus as AgentJob['status'] });
    const { states } = stateHarness([child, parent]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery((target, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice)
      ? new AgentParentLifecycleWakePolicy({
        findByTaskThread: async threadId => threadId === 'parent-thread'
          ? { ...parent, tasks: [task({ threadId, status: parentStatus as AgentJobTask['status'] })] } : undefined,
      }, { hasPendingDecision: async() => false }).canWake(target.threadId!) : true);
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();

    await states.transition('child-job', 0, { status: 'lost' });
    await service.recover();

    expect([...repository.rows.values()]).toHaveLength(1);
    expect([...repository.rows.values()][0].delivered).toBe(false);
    expect(delivery.wakes).toHaveLength(0);
    service.stop();
  });

  it('suppresses routine self-waking parks while capturing unexplained parks with safe reason codes only', async() => {
    // risk: routine scheduled waits and live-child waits flood parents while waiting on decisions; only unexplained parks notify.
    const { states } = stateHarness([
      job('scheduled', [task()]),
      job('waiting-children-reason', [task()]),
      job('waiting-children-count', [task()], { waitingOnChildren: 2 }),
      job('intentional', [task()]),
    ]);
    await states.transition('scheduled', 0, { status: 'parked', waitReason: 'CI secret=never-copy', wakeAt: 20_000 });
    await states.transition('waiting-children-reason', 0, { status: 'parked', waitReason: 'empty wake turn; parked with 2 live children' });
    await states.transition('waiting-children-count', 0, { status: 'parked', waitReason: 'waiting on child' });
    await states.transition('intentional', 0, { status: 'parked', waitReason: 'private user-provided pause text' });

    expect((await states.job('scheduled'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    expect((await states.job('waiting-children-reason'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    expect((await states.job('waiting-children-count'))?.tasks[0].parentLifecycleNotices).toBeUndefined();

    const intentionalNotices = (await states.job('intentional'))?.tasks[0].parentLifecycleNotices ?? [];
    expect(intentionalNotices.map(notice => notice.reason)).toEqual(['unknown']);
    expect(JSON.stringify(intentionalNotices)).not.toContain('private user-provided');
  });

  it('emits one new notice when a child resumes and re-enters a nonprogressing state', async() => {
    // risk: a real resume-repark cycle must not be collapsed into the earlier transition.
    const { states } = stateHarness([job('child-job', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();
    let delivered = repository.watchNextDelivered();

    await states.transition('child-job', 0, { status: 'parked' });
    await delivered;
    await states.transition('child-job', 0, { status: 'running' });
    delivered = repository.watchNextDelivered();
    await states.transition('child-job', 0, { status: 'parked' });
    await delivered;

    expect(delivery.wakes).toHaveLength(2);
    expect(new Set([...repository.rows.keys()]).size).toBe(2);
    service.stop();
  });

  it('rechecks parent eligibility at the active-run dispatch boundary', async() => {
    // risk: a parent paused between enqueue and wake must not be steered by a stale eligibility read.
    let checks = 0;
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery(() => ++checks === 1);
    delivery.running = true;
    const inbox = makeInbox(repository, delivery);
    const entry: AgentInboxEntry = {
      target: { channel: 'sulla-desktop', threadId: 'parent-thread' },
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'safe state notice', ids: { messageId: 'lifecycle-race', parentLifecycleNotice: true } },
    };
    await inbox.queue(entry);

    await inbox.wakePending(entry.target);

    expect(checks).toBe(2);
    expect(delivery.wakes).toHaveLength(0);
    expect(repository.rows.get('lifecycle-race')?.delivered).toBe(false);
  });

  it('steers eligible system notices on resume without claiming human or decision input', async() => {
    // risk: unrelated user/decision input must not strand a lifecycle notice in a mixed inbox claim.
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    delivery.running = true;
    const inbox = makeInbox(repository, delivery);
    const target = { channel: 'sulla-desktop', threadId: 'parent-thread' };
    const lifecycle: AgentInboxEntry = { target, envelope: {
      from: 'sulla-desktop', kind: 'parent', body: 'safe lifecycle state', ids: { messageId: 'lifecycle', parentLifecycleNotice: true },
    } };
    const human: AgentInboxEntry = { target, envelope: {
      from: 'human', kind: 'human', body: 'human message', ids: { messageId: 'human-message' },
    } };
    await inbox.queue(lifecycle);
    await inbox.queue(human);

    expect(await inbox.wakePending(target)).toBe(1);

    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0].entries.map(entry => entry.envelope.ids.messageId)).toEqual(['lifecycle']);
    expect(repository.rows.get('lifecycle')?.delivered).toBe(true);
    expect(repository.rows.get('human-message')?.delivered).toBe(false);
  });

  it('recovers a persisted outbox after a failed durable enqueue', async() => {
    // risk: interruption after task persistence but before inbox insert must be retried after restart.
    const { states } = stateHarness([job('child-job', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    repository.failNextEnqueue = true;
    const failed = repository.watchNextFailure();
    const firstService = new AgentParentLifecycleNoticeService(states, makeInbox(repository, new RecordingDelivery()));
    firstService.start();
    await states.transition('child-job', 0, { status: 'lost' });
    await failed;
    expect((await states.job('child-job'))?.tasks[0].parentLifecycleNotices).toHaveLength(1);
    firstService.stop();

    const delivery = new RecordingDelivery();
    const recovered = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    recovered.start();
    await recovered.recover();

    expect(delivery.wakes).toHaveLength(1);
    expect(repository.rows.size).toBe(1);
    expect((await states.job('child-job'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    recovered.stop();
  });

  it('replays the durable unread parent inbox after interruption between persistence and wake', async() => {
    // risk: a wake failure after mailbox persistence must not erase the notice or require the child to transition again.
    const { states } = stateHarness([job('child-job', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const firstDelivery = new RecordingDelivery();
    firstDelivery.failNextWake = true;
    const wakeFailure = firstDelivery.waitForFailure();
    const firstService = new AgentParentLifecycleNoticeService(states, makeInbox(repository, firstDelivery));
    firstService.start();

    await states.transition('child-job', 0, { status: 'lost' });
    await wakeFailure;
    const unread = [...repository.rows.values()][0];
    expect(unread.delivered).toBe(false);
    expect((await states.job('child-job'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    firstService.stop();

    const recoveredDelivery = new RecordingDelivery();
    expect(await makeInbox(repository, recoveredDelivery).replayPending()).toBe(1);
    expect(recoveredDelivery.wakes).toHaveLength(1);
    expect([...repository.rows.values()][0].delivered).toBe(true);
  });

  it('recovers lifecycle inbox rows after resume without waking or claiming unrelated messages', async() => {
    // risk: system resume must recover a queued lifecycle wake while leaving unrelated inbox work untouched.
    const { states } = stateHarness([job('resume-child', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const inbox = makeInbox(repository, delivery);
    const service = new AgentParentLifecycleNoticeService(states, inbox);
    const target = { channel: 'sulla-desktop', threadId: 'parent-thread' };
    await states.transition('resume-child', 0, { status: 'blocked' });
    const notice = (await states.job('resume-child'))!.tasks[0].parentLifecycleNotices![0];
    await inbox.queue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'already queued lifecycle', ids: { messageId: 'resume-inbox-only', parentLifecycleNotice: true } },
    });
    await inbox.queue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'outbox lifecycle', ids: { messageId: `parent-lifecycle:${ notice.id }`, parentLifecycleNotice: true } },
    });
    await inbox.queue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'unrelated message', ids: { messageId: 'resume-unrelated' } },
    });

    service.start();
    service.stop(); // Mirrors dispose() cancelling the old timers/listener.
    service.start();
    await service.recover();

    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0].entries.map(entry => entry.envelope.ids.messageId)).toEqual(['resume-inbox-only', `parent-lifecycle:${ notice.id }`]);
    expect(repository.rows.get('resume-inbox-only')?.delivered).toBe(true);
    expect(repository.rows.get(`parent-lifecycle:${ notice.id }`)?.delivered).toBe(true);
    expect(repository.rows.get('resume-unrelated')?.delivered).toBe(false);
    expect(repository.rows.get('resume-unrelated')?.owner).toBeUndefined();
    service.stop();
  });

  it('recovers a newer lifecycle notice even when an older human row sits ahead of it in the mailbox', async() => {
    // risk: symmetric HOL — an older queued human row must not starve lifecycle recovery on resume.
    const { states } = stateHarness([job('resume-child-hol', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const inbox = makeInbox(repository, delivery);
    const service = new AgentParentLifecycleNoticeService(states, inbox);
    const target = { channel: 'sulla-desktop', threadId: 'parent-thread' };
    await inbox.queue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'older human input', ids: { messageId: 'older-human-ahead' } },
    });
    await inbox.queue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'newer lifecycle notice', ids: { messageId: 'newer-lifecycle-behind', parentLifecycleNotice: true } },
    });

    service.start();
    await service.recover();

    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0].entries.map(entry => entry.envelope.ids.messageId)).toEqual(['newer-lifecycle-behind']);
    expect(repository.rows.get('newer-lifecycle-behind')?.delivered).toBe(true);
    expect(repository.rows.get('older-human-ahead')?.delivered).toBe(false);
    expect(repository.rows.get('older-human-ahead')?.owner).toBeUndefined();
    service.stop();
  });

  it('retries a transient wake failure without waiting for restart or another child transition', async() => {
    // risk: a durable unread row must not remain stranded after one transient wake exception.
    const { states } = stateHarness([job('child-job', [task()])]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    delivery.failNextWake = true;
    const delivered = repository.watchNextDelivered();
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();

    await states.transition('child-job', 0, { status: 'lost' });
    await delivered;

    expect(delivery.wakes).toHaveLength(2);
    expect([...repository.rows.values()].every(row => row.delivered)).toBe(true);
    service.stop();
  });

  it('does not create a direct-parent notice without a parent or duplicate a completed result handoff', async() => {
    // risk: no-parent children must not invent a destination, and completion/decision wakes stay on their existing path.
    const noParent = job('no-parent', [task()], { parentChannel: undefined, parentThreadId: undefined });
    const completedShape = task({ completion: { label: 'Worker', status: 'completed', output: 'done', threadId: 'child-thread' } });
    const completedResult = job('completed-result', [task()]);
    const { states } = stateHarness([noParent, completedResult]);
    await states.transition('no-parent', 0, { status: 'lost' });
    await states.transition('completed-result', 0, { status: 'error', completion: completedShape.completion });

    expect((await states.job('no-parent'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    expect((await states.job('completed-result'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
  });

  it('drops obsolete outbox notices during recovery when the child already resumed or completed', async() => {
    // risk: queued outbox notices from before a restart must not wake the parent once the child moved on.
    const resumed = job('resumed-child', [task({
      status: 'running',
      parentLifecycleNotices: [{ id: 'n-resumed', channel: 'sulla-desktop', threadId: 'parent-thread', state: 'blocked', reason: 'blocked', generation: 1, createdAt: 1_000 }],
    })]);
    const completed = job('completed-child', [task({
      status: 'completed',
      parentLifecycleNotices: [{ id: 'n-completed', channel: 'sulla-desktop', threadId: 'parent-thread', state: 'parked', reason: 'scheduled-wait', generation: 1, createdAt: 1_000 }],
    })], { status: 'completed' });
    const { states } = stateHarness([resumed, completed]);
    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery();
    const service = new AgentParentLifecycleNoticeService(states, makeInbox(repository, delivery));
    service.start();

    await service.recover();

    expect(delivery.wakes).toHaveLength(0);
    expect(repository.rows.size).toBe(0);
    expect((await states.job('resumed-child'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    expect((await states.job('completed-child'))?.tasks[0].parentLifecycleNotices).toBeUndefined();
    service.stop();
  });
});

describe('parent lifecycle staleness policy and inbox pruning', () => {
  it('silently acknowledges obsolete lifecycle entries in flush and wakePending without waking while keeping live notices', async() => {
    // risk: stale parked/blocked notices from finished or pruned jobs create phantom spinner flashes.
    const completedJob = job('done-job', [task({ status: 'completed' })], { status: 'completed' });
    const resumedJob = job('resumed-job', [task({ status: 'running' })]);
    const liveBlockedJob = job('live-blocked-job', [task({ status: 'blocked' })]);
    const { states } = stateHarness([completedJob, resumedJob, liveBlockedJob]);
    const staleness = new AgentParentLifecycleStalenessPolicy(states);

    const repository = new MemoryAgentInboxRepository();
    const delivery = new RecordingDelivery(undefined, (_target, entry) => staleness.isInboxEntryObsolete(entry));
    const inbox = makeInbox(repository, delivery);
    const target = { channel: 'sulla-desktop', threadId: 'parent-thread' };

    const makeNotice = (id: string, jobId: string, state: string): AgentInboxEntry => ({
      target,
      envelope: {
        from: 'sulla-desktop',
        kind: 'parent',
        body: `[Direct child lifecycle notice]\nA child agent entered the ${ state } state.\nReason: ${ state }.\nChild job: ${ jobId }; task: 0; generation: 1.`,
        ids: { messageId: id, jobId, taskIndex: 0, parentLifecycleNotice: true },
      },
    });

    await inbox.queue(makeNotice('obs-completed', 'done-job', 'parked'));
    await inbox.queue(makeNotice('obs-missing', 'pruned-job', 'parked'));
    await inbox.queue(makeNotice('obs-resumed', 'resumed-job', 'blocked'));
    await inbox.queue(makeNotice('live-blocked', 'live-blocked-job', 'blocked'));

    expect(await inbox.flush(target)).toBe(1);
    expect(delivery.wakes).toHaveLength(1);
    expect(delivery.wakes[0].entries.map(entry => entry.envelope.ids.messageId)).toEqual(['live-blocked']);
    expect([...repository.rows.values()].every(row => row.delivered)).toBe(true);

    delivery.running = true;
    await inbox.queue(makeNotice('obs-active-wake', 'done-job', 'parked'));
    expect(await inbox.wakePending(target, { lifecycleOnly: true })).toBe(0);
    expect(delivery.wakes).toHaveLength(1);
    expect(repository.rows.get('obs-active-wake')?.delivered).toBe(true);
  });

  it('fails open when child job storage throws so transient errors never drop live notices', async() => {
    const staleness = new AgentParentLifecycleStalenessPolicy({
      job: async() => { throw new Error('postgres unavailable'); },
    });
    const entry: AgentInboxEntry = {
      target: { channel: 'sulla-desktop', threadId: 'parent-thread' },
      envelope: {
        from: 'sulla-desktop',
        kind: 'parent',
        body: '[Direct child lifecycle notice]\nA child agent entered the blocked state.\nChild job: job-1; task: 0; generation: 1.',
        ids: { messageId: 'lc-err', jobId: 'job-1', taskIndex: 0, parentLifecycleNotice: true },
      },
    };
    await expect(staleness.isInboxEntryObsolete(entry)).resolves.toBe(false);
  });
});

describe('parent lifecycle wake policy', () => {
  it('wakes a dormant timed-park parent while preserving explicit pause/stop states', async() => {
    // risk: a future scheduled wake is still an ordinary park; child notices must be immediate while explicit stop/pause states stay terminal.
    const owner = job('parent', [task({ threadId: 'parent', status: 'parked', wakeAt: Date.now() + 60_000 })], { status: 'parked' });
    const policy = new AgentParentLifecycleWakePolicy({ findByTaskThread: async() => owner }, { hasPendingDecision: async() => false });

    expect(await policy.canWake('parent')).toBe(true);
  });

  it('wakes running and parked parents but preserves paused and stopped parents', async() => {
    // risk: automated child notices must never resurrect an explicitly stopped/paused parent task.
    let owner: AgentJob | undefined;
    const policy = new AgentParentLifecycleWakePolicy({ findByTaskThread: async() => owner }, { hasPendingDecision: async() => false });
    expect(await policy.canWake('top-level-parent')).toBe(true);

    owner = job('parent', [task({ threadId: 'parent', status: 'running' })]);
    expect(await policy.canWake('parent')).toBe(true);
    owner = job('parent', [task({ threadId: 'parent', status: 'parked' })], { status: 'parked' });
    expect(await policy.canWake('parent')).toBe(true);
    owner = job('parent', [task({ threadId: 'parent', status: 'stopped' })], { status: 'stopped' });
    expect(await policy.canWake('parent')).toBe(false);
    owner = job('parent', [task({ threadId: 'parent', status: 'paused' as AgentJobTask['status'] })]);
    expect(await policy.canWake('parent')).toBe(false);
    owner = job('parent', [task({ threadId: 'parent', status: 'running' })], { status: 'failed' });
    expect(await policy.canWake('parent')).toBe(false);
    const unavailable = new AgentParentLifecycleWakePolicy({ findByTaskThread: async() => { throw new Error('storage unavailable') } }, { hasPendingDecision: async() => false });
    expect(await unavailable.canWake('unavailable-parent')).toBe(false);
    const decisionUnavailable = new AgentParentLifecycleWakePolicy({ findByTaskThread: async() => owner }, {
      hasPendingDecision: async() => { throw new Error('decision storage unavailable'); },
    });
    expect(await decisionUnavailable.canWake('parent')).toBe(false);
    const pendingDecision = new AgentParentLifecycleWakePolicy({ findByTaskThread: async() => owner }, { hasPendingDecision: async() => true });
    expect(await pendingDecision.canWake('parent')).toBe(false);
  });
});
