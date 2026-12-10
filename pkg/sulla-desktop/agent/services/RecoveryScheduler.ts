// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export type RecoveryStageName = 'connectivity' | 'resumes' | 'workflow';

export interface RecoveryTask {
  /** Stable, payload-free identifier for one recovery item. */
  id: string;
  /** Higher values run first (newer and more important work should rank higher). */
  priority?: number;
  run(): void | Promise<void>;
  onExhausted?(): void;
}

export interface RecoveryStagePlan {
  name: RecoveryStageName;
  tasks: RecoveryTask[];
  concurrency?: number;
}

export interface RecoverySchedulerClock {
  now(): number;
  random(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RecoverySchedulerOptions {
  concurrency?: number;
  maxAttempts?: number;
  initialDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  clock?: RecoverySchedulerClock;
  log?: (line: string) => void;
}

interface ScheduledTask {
  task: RecoveryTask;
  attempt: number;
  order: number;
}

interface StageState {
  name: RecoveryStageName;
  concurrency: number;
  planned: boolean;
  finished: boolean;
  queue: ScheduledTask[];
  seenIds: Set<string>;
  queuedIds: Set<string>;
  retryTimers: Set<unknown>;
  waiters: Set<() => void>;
  running: number;
  enqueued: number;
  completed: number;
  exhausted: number;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

interface ActiveRecovery {
  promise: Promise<void>;
  currentStage?: RecoveryStageName;
  readonly stages: Map<RecoveryStageName, StageState>;
  readonly parallelRuns: Set<Promise<void>>;
  parallelConnectivity?: StageState;
  readonly resolve: () => void;
}

const STAGE_ORDER: readonly RecoveryStageName[] = ['connectivity', 'resumes', 'workflow'];
const SYSTEM_CLOCK: RecoverySchedulerClock = {
  now:       () => Date.now(),
  random:    () => Math.random(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Runs wake/startup recovery in ordered stages and bounds resume dispatch pressure. */
export class RecoveryScheduler {
  static readonly MAX_ATTEMPTS = 5;
  static readonly DEFAULT_CONCURRENCY = 3;
  static readonly MAX_CONCURRENCY = 3;

  private readonly clock: RecoverySchedulerClock;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly jitterRatio: number;
  private readonly log: (line: string) => void;
  private active?: ActiveRecovery;
  private enqueueOrder = 0;

  constructor(options: RecoverySchedulerOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.concurrency = this.normalizeConcurrency(options.concurrency ?? RecoveryScheduler.DEFAULT_CONCURRENCY);
    this.maxAttempts = Math.min(RecoveryScheduler.MAX_ATTEMPTS, Math.max(1, Math.floor(options.maxAttempts ?? RecoveryScheduler.MAX_ATTEMPTS)));
    this.initialDelayMs = Math.max(1, Math.floor(options.initialDelayMs ?? 1_000));
    this.maxDelayMs = Math.max(this.initialDelayMs, Math.floor(options.maxDelayMs ?? 30_000));
    this.jitterRatio = Math.min(1, Math.max(0, options.jitterRatio ?? 0.2));
    this.log = options.log ?? (line => console.log(line));
  }

  /** A concurrent recovery signal joins the in-flight recovery; duplicate keys are ignored. */
  runStages(plans: RecoveryStagePlan[]): Promise<void> {
    if (this.active) {
      const active = this.active;
      if (!active.currentStage) return active.promise.then(() => this.runStages(plans));
      const currentIndex = active.currentStage ? STAGE_ORDER.indexOf(active.currentStage) : -1;
      const nextRunPlans: RecoveryStagePlan[] = [];
      for (const plan of plans) {
        const planIndex = STAGE_ORDER.indexOf(plan.name);
        if (plan.name === 'connectivity' && currentIndex > planIndex) {
          this.runParallelConnectivityStage(active, plan);
          continue;
        }
        const state = active.stages.get(plan.name);
        if (!state || state.finished || planIndex < currentIndex) {
          if (plan.tasks.length && (!state || state.finished || planIndex < currentIndex)) nextRunPlans.push(plan);
          continue;
        }
        state.planned = true;
        if (plan.concurrency !== undefined) state.concurrency = this.normalizeConcurrency(plan.concurrency);
        this.enqueue(state, plan.tasks);
      }
      return nextRunPlans.length
        ? active.promise.then(() => this.runStages(nextRunPlans))
        : active.promise;
    }

    const stages = new Map<RecoveryStageName, StageState>();
    for (const name of STAGE_ORDER) {
      stages.set(name, this.createStage(name, this.concurrency));
    }
    for (const plan of plans) {
      const state = stages.get(plan.name)!;
      state.planned = true;
      if (plan.concurrency !== undefined) state.concurrency = this.normalizeConcurrency(plan.concurrency);
      this.enqueue(state, plan.tasks);
    }

    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    const active: ActiveRecovery = { promise, stages, parallelRuns: new Set(), resolve };
    this.active = active;
    void this.execute(active).then(resolve, () => resolve()).finally(() => {
      if (this.active === active) this.active = undefined;
    });
    return promise;
  }

  /** Adds work to an active stage, or runs that stage after an earlier one finishes. */
  runStage(plan: RecoveryStagePlan): Promise<void> {
    const active = this.active;
    if (!active) return this.runStages([plan]);
    if (!active.currentStage) return active.promise.then(() => this.runStage(plan));
    const currentIndex = active.currentStage ? STAGE_ORDER.indexOf(active.currentStage) : -1;
    if (plan.name === 'connectivity' && currentIndex > STAGE_ORDER.indexOf(plan.name)) {
      return this.runParallelConnectivityStage(active, plan);
    }
    const state = active.stages.get(plan.name)!;
    if (!state.finished && STAGE_ORDER.indexOf(plan.name) >= currentIndex) {
      state.planned = true;
      if (plan.concurrency !== undefined) state.concurrency = this.normalizeConcurrency(plan.concurrency);
      this.enqueue(state, plan.tasks);
      return state.promise;
    }
    return active.promise.then(() => this.runStage(plan));
  }

  /** Waits through the same injected, jittered backoff used for item retries. */
  waitBeforeRetry(attempt: number): Promise<number> {
    const delayMs = this.retryDelay(attempt);
    return new Promise(resolve => this.clock.setTimeout(() => resolve(delayMs), delayMs));
  }

  private normalizeConcurrency(value: number): number {
    return Math.min(RecoveryScheduler.MAX_CONCURRENCY, Math.max(1, Math.floor(value)));
  }

  private createStage(name: RecoveryStageName, concurrency: number): StageState {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done });
    return {
      name,
      concurrency,
      planned: false,
      finished: false,
      queue: [],
      seenIds: new Set(),
      queuedIds: new Set(),
      retryTimers: new Set(),
      waiters: new Set(),
      running: 0,
      enqueued: 0,
      completed: 0,
      exhausted: 0,
      promise,
      resolve,
    };
  }

  private enqueue(stage: StageState, tasks: RecoveryTask[]): void {
    for (const task of tasks) {
      if (!task.id || stage.seenIds.has(task.id)) continue;
      stage.seenIds.add(task.id);
      stage.queuedIds.add(task.id);
      stage.queue.push({ task, attempt: 0, order: this.enqueueOrder++ });
      stage.enqueued++;
      this.log(`[RecoveryScheduler] item queued stage=${ stage.name } id=${ task.id }`);
    }
    this.sortQueue(stage);
    this.signal(stage);
  }

  private async execute(active: ActiveRecovery): Promise<void> {
    for (const name of STAGE_ORDER) {
      const stage = active.stages.get(name)!;
      if (!stage.planned) continue;
      active.currentStage = name;
      this.log(`[RecoveryScheduler] stage start name=${ name } count=${ stage.enqueued } concurrency=${ stage.concurrency }`);
      await this.drain(stage);
      stage.finished = true;
      this.log(`[RecoveryScheduler] stage end name=${ name } queued=${ stage.enqueued } completed=${ stage.completed } exhausted=${ stage.exhausted }`);
      stage.resolve();
    }
    while (active.parallelRuns.size > 0) await Promise.all([...active.parallelRuns]);
    active.currentStage = undefined;
  }

  /** Connectivity must restore live subscriptions promptly, even while resumes are draining. */
  private runParallelConnectivityStage(active: ActiveRecovery, plan: RecoveryStagePlan): Promise<void> {
    let stage = active.parallelConnectivity;
    if (!stage || stage.finished) {
      stage = this.createStage('connectivity', this.normalizeConcurrency(plan.concurrency ?? this.concurrency));
      stage.planned = true;
      active.parallelConnectivity = stage;
      this.enqueue(stage, plan.tasks);
      const current = this.drain(stage).then(() => {
        stage!.finished = true;
        stage!.resolve();
      }, () => {
        this.log(`[RecoveryScheduler] stage end name=connectivity outcome=failed`);
        stage!.finished = true;
        stage!.resolve();
      });
      active.parallelRuns.add(current);
      void current.finally(() => active.parallelRuns.delete(current));
      return stage.promise;
    }

    stage.planned = true;
    if (plan.concurrency !== undefined) stage.concurrency = this.normalizeConcurrency(plan.concurrency);
    this.enqueue(stage, plan.tasks);
    return stage.promise;
  }

  private async drain(stage: StageState): Promise<void> {
    const running = new Set<Promise<void>>();
    for (;;) {
      while (stage.queue.length > 0 && stage.running < stage.concurrency) {
        const scheduled = stage.queue.shift()!;
        stage.queuedIds.delete(scheduled.task.id);
        stage.running++;
        const attemptPromise = this.runAttempt(stage, scheduled).finally(() => {
          stage.running--;
          running.delete(attemptPromise);
          this.signal(stage);
        });
        running.add(attemptPromise);
      }

      if (stage.queue.length === 0 && stage.running === 0 && stage.retryTimers.size === 0) return;
      if (running.size > 0) await Promise.race([...running, this.waitForChange(stage)]);
      else await this.waitForChange(stage);
    }
  }

  private async runAttempt(stage: StageState, scheduled: ScheduledTask): Promise<void> {
    const attempt = scheduled.attempt + 1;
    this.log(`[RecoveryScheduler] item started stage=${ stage.name } id=${ scheduled.task.id } attempt=${ attempt }`);
    try {
      await scheduled.task.run();
      stage.completed++;
      this.log(`[RecoveryScheduler] item finished stage=${ stage.name } id=${ scheduled.task.id } outcome=completed`);
    } catch {
      if (attempt >= this.maxAttempts) {
        stage.exhausted++;
        try { scheduled.task.onExhausted?.() } catch { /* preserve the bounded queue even if a cleanup callback fails */ }
        this.log(`[RecoveryScheduler] item finished stage=${ stage.name } id=${ scheduled.task.id } outcome=exhausted attempts=${ attempt }`);
        return;
      }

      const delayMs = this.retryDelay(attempt);
      this.log(`[RecoveryScheduler] item retry stage=${ stage.name } id=${ scheduled.task.id } attempt=${ attempt } delayMs=${ delayMs }`);
      const timerToken = {};
      stage.retryTimers.add(timerToken);
      this.clock.setTimeout(() => {
        stage.retryTimers.delete(timerToken);
        if (!stage.finished) {
          stage.queuedIds.add(scheduled.task.id);
          stage.queue.push({ ...scheduled, attempt, order: this.enqueueOrder++ });
          this.sortQueue(stage);
        }
        this.signal(stage);
      }, delayMs);
    }
  }

  private retryDelay(attempt: number): number {
    const exponential = Math.min(this.maxDelayMs, this.initialDelayMs * 2 ** Math.max(0, attempt - 1));
    const spread = (this.clock.random() * 2 - 1) * this.jitterRatio;
    return Math.min(this.maxDelayMs, Math.max(1, Math.round(exponential * (1 + spread))));
  }

  private sortQueue(stage: StageState): void {
    stage.queue.sort((left, right) => (right.task.priority ?? 0) - (left.task.priority ?? 0) || left.order - right.order);
  }

  private waitForChange(stage: StageState): Promise<void> {
    return new Promise(resolve => stage.waiters.add(resolve));
  }

  private signal(stage: StageState): void {
    for (const wake of stage.waiters) wake();
    stage.waiters.clear();
  }
}
