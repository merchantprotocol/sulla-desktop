// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { resultTracking, type ResultActivityRecord } from '../../../shared/agentResults/AgentResultCard';

import type { AgentJob, AgentJobTask } from '../../tools/agents/jobRegistry';
import type { AgentJobFailureObserver } from './AgentJobFailureLogger';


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
  jobsForList(limit: number, includeFinished: boolean, includeReports?: boolean): Promise<AgentJob[]>;
  jobsForProjection?(recentMs: number, options?: { liveChildren?: boolean }): Promise<AgentJob[]>;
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
  private readonly descendantReads = new Map<string, { expiresAt:number; storedAt:number; writeVersion:number; jobs:AgentJob[] }>();
  private readonly descendantInFlight = new Map<string, Promise<AgentJob[]>>();
  /** Bumped only when a durable job row is actually written; gates the lineage read cache. */
  private writeVersion = 0;
  private liveRefreshInFlight?: Promise<AgentJob[]>;
  /** Liveness reconciliation runs every 30s; reuse its snapshot until a durable job write lands. */
  private liveSnapshot?: { writeVersion: number; jobs: AgentJob[] };
  private readonly changes = new EventEmitter();
  private readiness:            () => Promise<void> = () => Promise.resolve();
  private readonly pendingTerminalWrites = new Set<string>();
  private readonly pendingTerminalPromises = new Map<string, Promise<void>>();
  /** Presentation snapshots stay hot until the existing durable-write event advances this instance. */
  private readonly listSnapshots = new Map<string, { writeVersion: number; jobs: AgentJob[] }>();
  private readonly projectionSnapshots = new Map<string, { writeVersion: number; expiresAt: number; jobs: AgentJob[] }>();
  private rosterSnapshot?: { writeVersion: number; jobs: AgentJob[] };

  constructor(private readonly store: AgentStateStore, private readonly cache: AgentStateCache, now: () => number = Date.now,
    private readonly mutations = new AgentJobMutationQueue(), private readonly failures?: AgentJobFailureObserver) {
    this.versionValue = now();
    this.clock = now;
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
    if (this.liveSnapshot?.writeVersion === this.writeVersion) return Promise.resolve(this.cloneJobs(this.liveSnapshot.jobs));
    if (this.liveRefreshInFlight) return this.liveRefreshInFlight;
    const readVersion = this.writeVersion;
    const refresh = this.loadLiveJobs().then(jobs => {
      if (this.writeVersion === readVersion) this.liveSnapshot = { writeVersion: readVersion, jobs: this.cloneJobs(jobs) };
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

  /**
   * Read-only, bounded view for the Live Agents projection. Deliberately does not wait for runtime
   * (Docker) inventory: showing agents must never depend on container inspection succeeding, and it must not
   * load every historical job. Status is derived in memory only; reconciliation still owns persisted changes.
   */
  async jobsForProjection(recentMs: number, options: { liveChildren?: boolean } = {}): Promise<AgentJob[]> {
    const boundedRecentMs = Math.max(0, Math.trunc(recentMs) || 0);
    const liveChildren = options.liveChildren === true;
    const cacheKey = `${ boundedRecentMs }:${ liveChildren }`;
    const now = this.clock();
    const readVersion = this.writeVersion;
    const cached = this.projectionSnapshots.get(cacheKey);
    if (cached?.writeVersion === this.writeVersion && now < cached.expiresAt) return this.cloneJobs(cached.jobs);
    const compact = this.store.jobsForProjection
      ? await this.store.jobsForProjection(boundedRecentMs, { liveChildren })
      : await this.store.jobsForList(100, true);
    const jobs = compact.map(job => this.withDerivedStatus(job));
    const nextExpiry = jobs
      .filter(job => !['running', 'parked'].includes(job.status))
      .reduce((expiry, job) => Math.min(expiry, (job.finishedAt ?? job.createdAt) + boundedRecentMs), Number.POSITIVE_INFINITY);
    if (this.writeVersion === readVersion) this.rememberProjection(cacheKey, jobs, nextExpiry, readVersion);
    return this.cloneJobs(jobs);
  }

  /** Bounded compact live task ownership for the turn roster, including dismissed live jobs. */
  async jobsForRoster(): Promise<AgentJob[]> {
    await this.ready();
    if (this.rosterSnapshot?.writeVersion === this.writeVersion) return this.cloneJobs(this.rosterSnapshot.jobs);
    const readVersion = this.writeVersion;
    if (!this.store.jobsForRoster) throw new Error('Compact live roster read is unavailable');
    const compact = await this.store.jobsForRoster();
    const jobs = compact.map(job => this.withDerivedStatus(job));
    if (this.writeVersion === readVersion) this.rosterSnapshot = { writeVersion: readVersion, jobs: this.cloneJobs(jobs) };
    return this.cloneJobs(jobs);
  }
  async job(jobId: string): Promise<AgentJob | undefined> { await this.ready(); return this.loadJob(jobId); }
  private async loadJob(jobId: string): Promise<AgentJob | undefined> {
    const persisted = await this.store.job(jobId);
    if (!persisted) { this.cache.jobs.delete(jobId); return undefined; }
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
    const includeReports = options?.includeReports === true;
    if (this.store.lineageForParentThread) {
      const cacheKey = `${ parentThreadId }:${ includeReports }`;
      const cached = this.descendantReads.get(cacheKey);
      if (cached && options?.maxStaleMs && this.clock() - cached.storedAt <= options.maxStaleMs) return cached.jobs;
      if (cached && cached.expiresAt > this.clock() && cached.writeVersion === this.writeVersion) return cached.jobs;
      // Single-flight: concurrent identical lineage reads share one recursive query.
      const running = this.descendantInFlight.get(cacheKey);
      if (running) return running;
      const read = this.readLineage(parentThreadId, includeReports).finally(() => { if (this.descendantInFlight.get(cacheKey) === read) this.descendantInFlight.delete(cacheKey); });
      this.descendantInFlight.set(cacheKey, read);
      return read;
    }
    const jobs = await this.store.jobsForList(100, true, includeReports); const threadIds = new Set([parentThreadId]); const descendants: AgentJob[] = [];
    let added = true;
    while (added) { added = false; for (const job of jobs) {
      if (descendants.includes(job) || !job.parentThreadId || !threadIds.has(job.parentThreadId)) continue;
      descendants.push(job); for (const task of job.tasks) if (task.threadId) threadIds.add(task.threadId); added = true;
    } }
    return descendants.sort((a, b) => a.createdAt - b.createdAt);
  }

  private async readLineage(parentThreadId: string, includeReports: boolean): Promise<AgentJob[]> {
    const startedAt = this.writeVersion;
    const cacheKey = `${ parentThreadId }:${ includeReports }`;
    const persisted = await this.store.lineageForParentThread!(parentThreadId, 100, includeReports);
    const jobs = persisted.map(job => this.withDerivedStatus(job)).filter(job => !job.dismissedAt);
    // Always remember the read, tagged with the write version it started at: strict readers still reject
    // it once any write overtook it (version mismatch), tolerant readers may reuse it for maxStaleMs.
    if (this.descendantReads.size >= 128 && !this.descendantReads.has(cacheKey)) this.descendantReads.delete(this.descendantReads.keys().next().value!);
    this.descendantReads.set(cacheKey, { expiresAt: this.clock() + 6_000, storedAt: this.clock(), writeVersion: startedAt, jobs });
    for (const job of jobs) this.cache.jobs.set(job.jobId, job);
    this.trimTerminalCache();
    return jobs;
  }

  async list(limit = 25, includeFinished = true, includeReports = false): Promise<AgentJob[]> {
    await this.ready();
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 25));
    const cacheKey = `${ safeLimit }:${ includeFinished }:${ includeReports }`;
    const readVersion = this.writeVersion;
    const cached = this.listSnapshots.get(cacheKey);
    if (cached?.writeVersion === this.writeVersion) return this.cloneJobs(cached.jobs);
    const compact = await this.store.jobsForList(safeLimit, includeFinished, includeReports);
    // Compact rows are presentation-only: never cache or persist them as whole jobs.
    const jobs = compact.map(job => this.withDerivedStatus(job)).filter(job => !job.dismissedAt).sort((a, b) => b.createdAt - a.createdAt);
    const active = jobs.filter(job => ['running', 'parked'].includes(job.status));
    const terminal = includeFinished ? jobs.filter(job => !['running', 'parked'].includes(job.status)).slice(0, safeLimit) : [];
    const snapshot = [...active, ...terminal].sort((a, b) => b.createdAt - a.createdAt);
    if (this.writeVersion === readVersion) this.rememberList(cacheKey, snapshot, readVersion);
    return this.cloneJobs(snapshot);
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
    const next = this.withDerivedStatus(job); await this.store.insertJob(next); this.writeVersion++; this.cache.jobs.set(next.jobId, next); this.trimTerminalCache(); this.emitChange(); this.changes.emit('job', next, next); return next;
  }

  async claimInterruptedJobs(maxResumes = 2, eligible: (job: AgentJob) => Promise<boolean> = () => Promise.resolve(true)): Promise<{ resumable: AgentJob[]; exhausted: AgentJob[] }> {
    const result: { resumable: AgentJob[]; exhausted: AgentJob[] } = { resumable: [], exhausted: [] };
    const candidates = (await this.store.jobsForList(1, false)).filter(job => job.status === 'running' && job.visibility !== 'tab')
      .sort((left, right) => left.createdAt - right.createdAt || left.jobId.localeCompare(right.jobId));
    for (const candidate of candidates) {
      const claimed = await this.claimInterruptedJob(candidate.jobId, maxResumes, eligible);
      result.resumable.push(...claimed.resumable);
      result.exhausted.push(...claimed.exhausted);
    }
    return result;
  }

  /** List rows are presentation projections. Recovery always validates the full durable task record. */
  async claimInterruptedJob(jobId: string, maxResumes = 2, eligible: (job: AgentJob) => Promise<boolean> = () => Promise.resolve(true)): Promise<{ resumable: AgentJob[]; exhausted: AgentJob[] }> {
    const result: { resumable: AgentJob[]; exhausted: AgentJob[] } = { resumable: [], exhausted: [] };
    const candidate = await this.store.job(jobId);
    if (candidate?.status !== 'running' || candidate.visibility === 'tab' || !await eligible(candidate)) return result;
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
      const next = deriveStatus ? this.withDerivedStatus(candidate) : candidate;
      if (precondition && !await precondition(current, next)) return undefined;
      if (persist && !await persist(next)) return undefined;
      // A reconcile pass that changes nothing must not rewrite the row (tasks jsonb) or invalidate read caches.
      const changed = JSON.stringify(current) !== JSON.stringify(next);
      if (persist) this.writeVersion++;
      else if (changed) { await this.store.replaceState(next); this.writeVersion++; }
      this.cache.jobs.set(next.jobId, next);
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

  touch(): void { this.writeVersion++; this.emitChange(); }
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

  private cloneJobs(jobs: AgentJob[]): AgentJob[] { return jobs.map(job => structuredClone(job)); }

  private rememberList(key: string, jobs: AgentJob[], writeVersion: number): void {
    if (this.listSnapshots.size >= 64 && !this.listSnapshots.has(key)) this.listSnapshots.delete(this.listSnapshots.keys().next().value!);
    this.listSnapshots.set(key, { writeVersion, jobs: this.cloneJobs(jobs) });
  }

  private rememberProjection(key: string, jobs: AgentJob[], expiresAt: number, writeVersion: number): void {
    if (this.projectionSnapshots.size >= 16 && !this.projectionSnapshots.has(key)) this.projectionSnapshots.delete(this.projectionSnapshots.keys().next().value!);
    this.projectionSnapshots.set(key, { writeVersion, expiresAt, jobs: this.cloneJobs(jobs) });
  }
}
