// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { resultTracking, type ResultActivityRecord } from '../../../shared/agentResults/AgentResultCard';

import type { AgentJob, AgentJobTask, AgentParentLifecycleNotice } from '../../tools/agents/jobRegistry';
import type { AgentJobFailureObserver } from './AgentJobFailureLogger';
import { AgentParentLifecycleTransitionCapture } from './AgentParentLifecycleTransitionCapture';
import { AgentLineageReadCache } from './AgentLineageReadCache';
import { AgentStateReadSnapshots } from './AgentStateReadSnapshots';


/** A blocked task is live only while its blocker is open; a returned blocked result is settled. */
function isOpenBlocker(task: AgentJobTask): boolean { return task.status === 'blocked' && !task.returnedAt && !task.finishedAt; }
function isLiveTask(task: AgentJobTask): boolean { return ['queued', 'running', 'parked'].includes(task.status) || isOpenBlocker(task); }
export interface AgentStateStore {
  resultTrackingForParentThread?(owner: string): Promise<ResultActivityRecord[]>;
  /** Running/parked jobs only (bounded working set). Optional so test doubles may omit it. */
  liveJobs?(): Promise<AgentJob[]>;
  /** Compact running/parked roster projection; unlike UI lists it retains dismissed live jobs. */
  jobsForRoster?(): Promise<AgentJob[]>;
  jobsForParentThread?(parentThreadId: string): Promise<AgentJob[]>;
  lineageForParentThread?(parentThreadId: string, limit?: number, includeReports?: boolean): Promise<AgentJob[]>;
  job(jobId: string): Promise<AgentJob | undefined>;
  allJobs?(): Promise<AgentJob[]>;
  jobsForList(limit: number, includeFinished: boolean, includeReports?: boolean): Promise<AgentJob[]>;
  jobsForProjection?(recentMs: number, options?: { liveChildren?: boolean }): Promise<AgentJob[]>;
  pendingParentLifecycleNoticeJobIds?(): Promise<string[]>;
  insertJob(job: AgentJob): Promise<void>;
  replaceState(job: AgentJob): Promise<void>;
  cascadeJobs(jobId: string): Promise<AgentJob[]>;
  replaceStateIfActivityUnchanged(job: AgentJob, taskIndex: number, observedActivity: number | null): Promise<boolean>;
}
export interface AgentStateCache { jobs: Map<string, AgentJob>; }
export type AgentStateChangeListener = (version: number) => void;
export type AgentJobChangeListener = (previous: AgentJob, next: AgentJob) => void;
export type AgentStateMutationPrecondition = (current: AgentJob, candidate: AgentJob) => boolean | Promise<boolean>;

/** Instance-owned serialization for read/modify/write operations on one job. */
export class AgentJobMutationQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(jobId: string, mutation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(jobId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve });
    const tail = previous.catch(() => undefined).then(() => current);
    this.tails.set(jobId, tail);
    await previous.catch(() => undefined);
    try { return await mutation() }
    finally {
      release();
      if (this.tails.get(jobId) === tail) this.tails.delete(jobId);
    }
  }
}

/** Sole write-through owner for durable and process-local agent state. */
export class AgentStateService {
  private versionValue: number;
  private readonly clock:() => number;
  /** Bumped only when a durable job row is actually written; gates the lineage read cache. */
  private writeVersion = 0;
  private liveRefreshInFlight?: Promise<AgentJob[]>;
  /** Liveness reconciliation runs every 30s; reuse its snapshot until a durable job write lands. */
  private liveSnapshot?: { writeVersion: number; jobs: AgentJob[] };
  private readonly changes = new EventEmitter();
  private readiness:            () => Promise<void> = () => Promise.resolve();
  private readonly pendingTerminalWrites = new Set<string>();
  private readonly pendingTerminalPromises = new Map<string, Promise<void>>();
  private readonly presentationJobReads = new Map<string, {
    expiresAt: number;
    job: AgentJob | null;
    pending?: Promise<AgentJob | null>;
  }>();
  private readonly presentationJobReadTtlMs = 5_000;
  private readonly readSnapshots: AgentStateReadSnapshots;
  private readonly lineageReads: AgentLineageReadCache;
  private readonly parentLifecycleTransitions: AgentParentLifecycleTransitionCapture;

  constructor(private readonly store: AgentStateStore, private readonly cache: AgentStateCache, now: () => number = Date.now,
    private readonly mutations = new AgentJobMutationQueue(), private readonly failures?: AgentJobFailureObserver,
    private readonly idGenerator: () => string = randomUUID) {
    this.versionValue = now();
    this.clock = now;
    this.parentLifecycleTransitions = new AgentParentLifecycleTransitionCapture(this.clock, this.idGenerator);
    this.readSnapshots = new AgentStateReadSnapshots(store, this.clock, () => this.writeVersion, job => this.withDerivedStatus(job));
    this.lineageReads = new AgentLineageReadCache(store, this.clock, () => this.writeVersion,
      job => this.withDerivedStatus(job), jobs => {
        for (const job of jobs) this.cache.jobs.set(job.jobId, job);
        this.trimTerminalCache();
      });
  }

  get version(): number { return this.versionValue; }
  setReadiness(readiness: Promise<unknown> | (() => Promise<unknown>)): void {
    // A provider allows transient startup failures to recover without leaving a
    // rejected promise installed for the lifetime of the process.
    this.readiness = async() => { await (typeof readiness === 'function' ? readiness() : readiness) };
  }
  async ready(): Promise<void> { await this.readiness(); }
  onChange(listener: AgentStateChangeListener): () => void {
    this.changes.on('change', listener);
    return () => this.changes.off('change', listener);
  }

  onJobChange(listener: AgentJobChangeListener): () => void {
    this.changes.on('job', listener);
    return () => this.changes.off('job', listener);
  }

  private refreshLiveUnsafe(): Promise<AgentJob[]> {
    if (this.liveSnapshot?.writeVersion === this.writeVersion) return Promise.resolve(this.liveSnapshot.jobs.map(job => structuredClone(job)));
    if (this.liveRefreshInFlight) return this.liveRefreshInFlight;
    const readVersion = this.writeVersion;
    const refresh = this.loadLiveJobs().then(jobs => {
      if (this.writeVersion === readVersion) this.liveSnapshot = { writeVersion: readVersion, jobs: jobs.map(job => structuredClone(job)) };
      return jobs;
    }).finally(() => {
      if (this.liveRefreshInFlight === refresh) this.liveRefreshInFlight = undefined;
    });
    this.liveRefreshInFlight = refresh;
    return refresh;
  }

  /** Reconciliation is intentionally scoped to the live working set. */
  private async loadLiveJobs(): Promise<AgentJob[]> {
    const durable = this.store.liveJobs
      ? await this.store.liveJobs()
      : await this.store.jobsForList(100, false);
    const durableIds = new Set(durable.map(job => job.jobId));
    for (const [cachedId, cached] of this.cache.jobs) {
      // A live read says nothing about terminal rows, which stay cached until trimmed.
      if (!durableIds.has(cachedId) && ['running', 'parked'].includes(cached.status)) this.cache.jobs.delete(cachedId);
    }
    const jobs: AgentJob[] = [];
    for (const persisted of durable) {
      const derived = this.withDerivedStatus(persisted);
      const current = derived !== persisted
        ? await this.mutateJob(persisted.jobId, current => this.withDerivedStatus(current)) : persisted;
      if (!current) continue;
      this.cache.jobs.set(current.jobId, current);
      this.rememberPresentationJob(current.jobId, current);
      jobs.push(current);
    }
    this.trimTerminalCache();
    return jobs;
  }

  /** Keep active/parked work and unsettled results, but do not pin durable history in memory. */
  private trimTerminalCache(): void {
    const settled = Array.from(this.cache.jobs.values()).filter(job =>
      ['completed', 'failed', 'stopped'].includes(job.status)
      && !job.tasks.some(task => isLiveTask(task))
      && (job.status !== 'completed' || job.tasks.every(task => task.returnedAt || ['stopped', 'error'].includes(task.status))))
      .sort((a, b) => b.createdAt - a.createdAt);
    for (const job of settled.slice(100)) this.cache.jobs.delete(job.jobId);
  }

  /** Reconciliation-only read, used to establish the readiness gate itself. */
  async jobsBeforeReady(): Promise<AgentJob[]> { return this.refreshLiveUnsafe(); }
  /** Bounded refresh of the running/parked working set. */
  async refreshLive(): Promise<AgentJob[]> { await this.ready(); return this.refreshLiveUnsafe(); }
  /** Visible jobs launched from one conversation: one indexed read, never the whole table. */
  async jobsForParentThread(parentThreadId: string): Promise<AgentJob[]> {
    await this.ready();
    const jobs = this.store.jobsForParentThread
      ? await this.store.jobsForParentThread(parentThreadId)
      : (await this.store.jobsForList(100, true)).filter(job => job.parentThreadId === parentThreadId);
    return jobs.map(job => this.withDerivedStatus(job)).filter(job => !job.dismissedAt);
  }

  async resultTrackingForParentThread(owner: string): Promise<ResultActivityRecord[]> {
    if (this.store.resultTrackingForParentThread) return this.store.resultTrackingForParentThread(owner);
    const jobs = this.store.jobsForParentThread
      ? await this.store.jobsForParentThread(owner)
      : (await this.store.jobsForList(100, true)).filter(job => job.parentThreadId === owner);
    return jobs.filter(job => job.parentThreadId === owner).flatMap(job => job.tasks.map((task, taskIndex) => ({
      jobId:    job.jobId,
      taskIndex,
      threadId: task.threadId,
      status:   task.status === 'error' && task.completion?.status === 'completed' ? 'completed' : task.status,
      ...resultTracking(task),
    })));
  }

  /** Bounded recovery index for outbox rows; production storage avoids hydrating unrelated job history. */
  async pendingParentLifecycleNoticeJobIds(): Promise<string[]> {
    await this.ready();
    if (this.store.pendingParentLifecycleNoticeJobIds) return this.store.pendingParentLifecycleNoticeJobIds();
    if (!this.store.allJobs) return [];
    return (await this.store.allJobs()).filter(job => job.tasks.some(task => (task.parentLifecycleNotices?.length ?? 0) > 0)).map(job => job.jobId);
  }

  /**
   * Read-only, bounded view for the Live Agents projection. Deliberately does not wait for runtime
   * (Docker) inventory: showing agents must never depend on container inspection succeeding, and it must not
   * load every historical job. Status is derived in memory only; reconciliation still owns persisted changes.
   */
  async jobsForProjection(recentMs: number, options: { liveChildren?: boolean } = {}): Promise<AgentJob[]> {
    const jobs = await this.readSnapshots.jobsForProjection(recentMs, options);
    for (const job of jobs) this.rememberPresentationJob(job.jobId, job);
    return jobs;
  }

  /** Bounded compact live task ownership for the turn roster, including dismissed live jobs. */
  async jobsForRoster(): Promise<AgentJob[]> {
    await this.ready();
    return this.readSnapshots.jobsForRoster();
  }
  async job(jobId: string): Promise<AgentJob | undefined> { await this.ready(); return this.loadJob(jobId); }

  /** Presentation-only status read with a bounded cross-process stale window. Durable writes update this snapshot immediately. */
  async jobForPresentation(jobId: string): Promise<AgentJob | undefined> {
    await this.ready();
    const now = this.clock();
    const cached = this.presentationJobReads.get(jobId);
    if (cached && (cached.expiresAt ?? 0) > now) return cached.job ? structuredClone(cached.job) : undefined;
    if (cached?.pending) {
      const job = await cached.pending;
      return job ? structuredClone(job) : undefined;
    }

    const pending = this.loadJob(jobId).then(job => job ?? null);
    this.rememberPendingPresentationJob(jobId, pending);
    try {
      const job = await pending;
      const current = this.presentationJobReads.get(jobId);
      if (current?.pending === pending) this.rememberPresentationJob(jobId, job);
      return job ? structuredClone(job) : undefined;
    } catch (error) {
      if (this.presentationJobReads.get(jobId)?.pending === pending) this.presentationJobReads.delete(jobId);
      throw error;
    }
  }

  private rememberPendingPresentationJob(jobId: string, pending: Promise<AgentJob | null>): void {
    this.trimPresentationJobReads(jobId);
    this.presentationJobReads.set(jobId, { expiresAt: 0, job: null, pending });
  }

  private rememberPresentationJob(jobId: string, job: AgentJob | null): void {
    this.trimPresentationJobReads(jobId);
    this.presentationJobReads.set(jobId, {
      expiresAt: this.clock() + this.presentationJobReadTtlMs,
      job: job ? structuredClone(job) : null,
    });
  }

  private trimPresentationJobReads(retainingJobId: string): void {
    if (this.presentationJobReads.size < 256 || this.presentationJobReads.has(retainingJobId)) return;
    this.presentationJobReads.delete(this.presentationJobReads.keys().next().value!);
  }

  private async loadJob(jobId: string): Promise<AgentJob | undefined> {
    const persisted = await this.store.job(jobId);
    if (!persisted) {
      this.cache.jobs.delete(jobId);
      return undefined;
    }
    const derived = this.withDerivedStatus(persisted);
    const current = derived !== persisted
      ? await this.mutateJob(jobId, job => this.withDerivedStatus(job)) : persisted;
    if (current) this.cache.jobs.set(jobId, current);
    this.trimTerminalCache();
    return current;
  }
  /** Write-side lookup. Lifecycle writes must not wait for boot reconciliation. */
  async jobForWrite(jobId: string): Promise<AgentJob | undefined> {
    const cached = this.cache.jobs.get(jobId);
    if (cached) return cached;
    return this.loadJob(jobId);
  }

  /**
   * `maxStaleMs` lets a presentation poll (the sub-agent rail, every 3s per open chat) reuse a recent
   * read even though some job was written since. With several agents writing constantly the strict
   * write-version check never hit, so every poll re-ran the recursive lineage query. Callers that need
   * exact state (kill, fleet decisions) omit it and keep the strict behaviour.
   */
  async descendants(parentThreadId: string, options?: { maxStaleMs?: number; includeReports?: boolean }): Promise<AgentJob[]> {
    await this.ready();
    return this.lineageReads.descendants(parentThreadId, options);
  }

  async list(limit = 25, includeFinished = true, includeReports = false): Promise<AgentJob[]> {
    await this.ready();
    return this.readSnapshots.list(limit, includeFinished, includeReports);
  }

  isLive(job: AgentJob, task: AgentJobTask): boolean { return ['running', 'parked'].includes(job.status) && ['queued', 'running', 'parked', 'blocked'].includes(task.status); }
  hasPendingTerminalWrite(jobId: string): boolean { return this.pendingTerminalWrites.has(jobId); }
  markPendingTerminalWrite(jobId: string): void { this.pendingTerminalWrites.add(jobId); }
  async awaitPendingTerminalWrite(jobId: string): Promise<void> { await this.pendingTerminalPromises.get(jobId); }
  commitPendingTerminal(job: AgentJob): Promise<void> {
    this.markPendingTerminalWrite(job.jobId);
    const pending = this.commit(job);
    this.pendingTerminalPromises.set(job.jobId, pending);
    void pending.then(() => this.pendingTerminalPromises.delete(job.jobId), () => this.pendingTerminalPromises.delete(job.jobId));
    return pending;
  }

  async create(job: AgentJob): Promise<AgentJob> {
    const next = this.withDerivedStatus(job); await this.store.insertJob(next); this.writeVersion++; this.cache.jobs.set(next.jobId, next); this.rememberPresentationJob(next.jobId, next); this.trimTerminalCache(); this.emitChange(); this.changes.emit('job', next, next); return next;
  }

  async claimInterruptedJobs(maxResumes = 2, eligible: (job: AgentJob) => Promise<boolean> = () => Promise.resolve(true)): Promise<{ resumable: AgentJob[]; exhausted: AgentJob[] }> {
    const result: { resumable: AgentJob[]; exhausted: AgentJob[] } = { resumable: [], exhausted: [] };
    const recoverable = async(job: AgentJob): Promise<boolean> => !job.tasks.some(task => task.remote !== undefined || task.runLocation === 'remote') && await eligible(job);
    const candidates = (await this.store.jobsForList(1, false)).filter(job => job.status === 'running' && job.visibility !== 'tab' && !job.tasks.some(task => task.remote !== undefined || task.runLocation === 'remote'))
      .sort((left, right) => left.createdAt - right.createdAt || left.jobId.localeCompare(right.jobId));
    for (const candidate of candidates) {
      const claimed = await this.claimInterruptedJob(candidate.jobId, maxResumes, recoverable);
      result.resumable.push(...claimed.resumable);
      result.exhausted.push(...claimed.exhausted);
    }
    return result;
  }

  /** List rows are presentation projections. Recovery always validates the full durable task record. */
  async claimInterruptedJob(jobId: string, maxResumes = 2, eligible: (job: AgentJob) => Promise<boolean> = () => Promise.resolve(true)): Promise<{ resumable: AgentJob[]; exhausted: AgentJob[] }> {
    const result: { resumable: AgentJob[]; exhausted: AgentJob[] } = { resumable: [], exhausted: [] };
    const candidate = await this.store.job(jobId);
    if (candidate?.status !== 'running' || candidate.visibility === 'tab'
      || candidate.tasks.some(task => task.remote !== undefined || task.runLocation === 'remote') || !await eligible(candidate)) return result;
    let settled = false;
    let exhausted = false;
    const changed = await this.mutateJob(jobId, current => {
      if (current.status !== 'running' || current.visibility === 'tab') return undefined;
      if (!current.tasks.some(task => isLiveTask(task))) { settled = true; return this.withDerivedStatus(current); }
      exhausted = (current.restartResumeCount ?? 0) >= maxResumes;
      return exhausted
        ? { ...current, status: 'failed', error: 'runtime restart recovery limit exceeded', finishedAt: Date.now(), waitingOnChildren: 0 }
        : { ...current, restartResumeCount: (current.restartResumeCount ?? 0) + 1 };
    }, undefined, false);
    if (changed && !settled) (exhausted ? result.exhausted : result.resumable).push(changed);
    return result;
  }

  /** The only whole-row mutation boundary: latest durable read, mutation, write, cache, and publish share one per-job queue. */
  async mutateJob(jobId: string, mutate: (current: AgentJob) => AgentJob | undefined,
    persist?: (next: AgentJob) => Promise<boolean>, deriveStatus = true,
    precondition?: AgentStateMutationPrecondition): Promise<AgentJob | undefined> {
    return this.mutations.run(jobId, async() => {
      const current = await this.store.job(jobId);
      if (!current) return undefined;
      const candidate = mutate(structuredClone(current));
      if (!candidate) return undefined;
      let next = deriveStatus ? this.withDerivedStatus(candidate) : candidate;
      if (precondition && !await precondition(current, next)) return undefined;
      next = this.parentLifecycleTransitions.capture(current, next);
      if (persist && !await persist(next)) return undefined;
      // A reconcile pass that changes nothing must not rewrite the row (tasks jsonb) or invalidate read caches.
      const changed = JSON.stringify(current) !== JSON.stringify(next);
      if (persist) this.writeVersion++;
      else if (changed) { await this.store.replaceState(next); this.writeVersion++; }
      this.cache.jobs.set(next.jobId, next);
      this.rememberPresentationJob(next.jobId, next);
      this.trimTerminalCache();
      this.emitChange();
      if (changed) this.changes.emit('job', current, next);
      this.pendingTerminalWrites.delete(next.jobId);
      this.failures?.observe(current, next);
      return next;
    });
  }

  /** Compatibility name for task-level callers; all writes still enter mutateJob. */
  async update(jobId: string, mutate: (current: AgentJob) => AgentJob): Promise<AgentJob | undefined> {
    return this.mutateJob(jobId, mutate);
  }

  async transition(jobId: string, taskIndex: number, patch: Partial<AgentJobTask>, jobPatch: Partial<AgentJob> = {}): Promise<AgentJob | undefined> {
    return this.update(jobId, current => ({ ...current, ...jobPatch, tasks: current.tasks.map((task, index) => index === taskIndex ? { ...task, ...patch } : task) }));
  }

  async transitionIfActivityUnchanged(jobId: string, taskIndex: number, observedActivity: number | null, patch: Partial<AgentJobTask>, jobPatch: Partial<AgentJob>,
    precondition?: AgentStateMutationPrecondition): Promise<boolean> {
    const changed = await this.mutateJob(jobId, current => current.tasks[taskIndex] && ['queued', 'running', 'blocked'].includes(current.tasks[taskIndex].status)
      ? { ...current, ...jobPatch, tasks: current.tasks.map((task, index) => index === taskIndex ? { ...task, ...patch } : task) }
      : undefined, next => this.store.replaceStateIfActivityUnchanged(next, taskIndex, observedActivity), true, precondition);
    return Boolean(changed);
  }

  async stopCascade(jobId: string, stoppedBy?: AgentJob['stoppedBy'], reason = 'Stopped'): Promise<string[]> {
    const jobs = await this.store.cascadeJobs(jobId);
    const finishedAt = Date.now(); const stoppedIds: string[] = [];
    for (const job of jobs) {
      const stopped = await this.mutateJob(job.jobId, current => {
        if (!['running', 'parked', 'failed'].includes(current.status)) return undefined;
        return { ...current, status: 'stopped', finishedAt, waitingOnChildren: 0, completionDeliveredAt: finishedAt,
          stoppedBy, stopReason: reason, tasks: current.tasks.map(task => ['queued', 'running', 'parked'].includes(task.status)
            ? { ...task, status: 'stopped', finishedAt } : task) };
      }, undefined, false);
      if (stopped) stoppedIds.push(job.jobId);
    }
    return stoppedIds;
  }

  /** Publish transient derived state without invalidating the durable agent_jobs snapshots. */
  notifyPresentationChange(): void { this.emitChange(); }
  /** Invalidate durable reads after a direct agent_jobs write outside this service's mutation path. */
  touch(): void { this.writeVersion++; this.presentationJobReads.clear(); this.emitChange(); }
  async commit(job: AgentJob): Promise<void> {
    await this.mutateJob(job.jobId, () => job);
  }

  private withDerivedStatus(job: AgentJob): AgentJob {
    if (job.status === 'stopped' || job.tasks.length === 0) return job;
    const statuses = job.tasks.map(task => task.status); let status: AgentJob['status'];
    // A task that already returned a blocked result is settled; only an open blocker keeps the job running.
    // Live and parked tasks win over a sibling's error: 'failed' is terminal (never woken or
    // reclaimed), so one errored task must not strand healthy siblings that are still working.
    if (job.tasks.some(task => ['queued', 'running'].includes(task.status) || isOpenBlocker(task))) status = 'running';
    else if (statuses.some(value => value === 'parked')) status = 'parked';
    else if (job.tasks.some(task => task.status === 'error' && task.completion?.status !== 'completed')) status = 'failed';
    else if (statuses.every(value => value === 'stopped')) status = 'stopped';
    else status = 'completed';
    // A terminal rollup always carries finishedAt: a task settling as error/completed flips the job
    // terminal here, and persisting it with finished_at NULL leaves history rows that never finished.
    const finishedAt = status === 'running' || status === 'parked' || job.finishedAt != null ? job.finishedAt : this.terminalFinishedAt(job);
    return status === job.status && finishedAt === job.finishedAt ? job : { ...job, status, finishedAt };
  }
  /** The latest task finish time is when the job actually ended; the clock covers tasks without one. */
  private terminalFinishedAt(job: AgentJob): number {
    const taskFinishes = job.tasks.map(task => task.finishedAt).filter((value): value is number => typeof value === 'number');
    return taskFinishes.length > 0 ? Math.max(...taskFinishes) : this.clock();
  }
  private emitChange(): void { this.versionValue = Math.max(this.versionValue + 1, Date.now()); this.changes.emit('change', this.versionValue); }

}
