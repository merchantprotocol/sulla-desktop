// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobTask } from '../../tools/agents/jobRegistry';
import type { AgentStateService } from './AgentStateService';
import type { AgentTaskActivityCheckin, AgentTaskActivityProjector } from './AgentTaskActivityProjector';
import { AgentJobLivenessPolicy } from '../../services/AgentJobLivenessPolicy';
import { ActiveContainerRecoveryRegistry } from './ActiveContainerRecoveryRegistry';
import { LiveTaskStatusProjector } from './LiveTaskStatusProjector';
import { StrandedTaskPolicy } from './StrandedTaskPolicy';
import { StrandedTaskResultBuilder } from './StrandedTaskResultBuilder';
import { ReturnedTaskSettlement } from '../../services/ReturnedTaskSettlement';
import { RemoteMirrorLivenessProbe } from './remoteJobs/RemoteMirrorLivenessProbe';
/** Settles a task that called return_result but whose runner is gone (ReturnedTaskSettlement). */
export interface ReturnedTaskSettler { settle(jobId: string, taskIndex: number): Promise<boolean>; }
export interface AgentLivenessProbe {
  graph(task: AgentJobTask): boolean;
  container(task: AgentJobTask): Promise<boolean | undefined>;
  lastCheckin(jobId: string, taskIndex: number): Promise<number | null>;
  /** Optional lifecycle/capability liveness check (false = lifecycle/capability is no longer live). */
  lifecycle?(task: AgentJobTask): Promise<boolean | undefined> | boolean | undefined;
  /**
   * Optional tri-state runtime ownership check for tab tasks:
   * true = live tab/graph/runner/children still own the thread, false = confirmed dead runtime,
   * undefined = cannot be proven yet (fail closed).
   */
  tabRuntime?(task: AgentJobTask): Promise<boolean | undefined> | boolean | undefined;
  /** Optional pending-decision check (true = task is legitimately waiting on a decision card/human). */
  waitingForDecision?(task: AgentJobTask): Promise<boolean> | boolean;
}
export interface AgentLivenessConfig {
  quietAfterMs: number;
  lostAfterMs: number;
  intervalMs: number;
  /** Grace before flagging a container task whose container was never observed live yet. */
  containerStartupGraceMs?: number;
}
export interface AgentLivenessLogger { warn(message: string): void; }
const DEFAULT_CONFIG: AgentLivenessConfig = { quietAfterMs: 5 * 60_000, lostAfterMs: 2 * 60 * 60_000, intervalMs: 30_000 };
const DEFAULT_CONTAINER_STARTUP_GRACE_MS = 60_000;

/** Eager and periodic repair of durable rows that no longer have a live run. */
export class AgentLivenessReconciler {
  private timer?: ReturnType<typeof setInterval>;
  private inFlight?: Promise<number>;
  private readonly config: AgentLivenessConfig;
  private readonly containerStartupGraceMs: number;
  private readonly policy: AgentJobLivenessPolicy;
  private readinessRecovery?: { isReady(): boolean; retryNow(): Promise<void> };
  constructor(private readonly states: AgentStateService, private readonly probe: AgentLivenessProbe,
    private readonly activity: AgentTaskActivityProjector,
    private readonly clock: () => number = Date.now, config: Partial<AgentLivenessConfig> = {}, policy = new AgentJobLivenessPolicy(),
    private readonly liveTasks: LiveTaskStatusProjector = new LiveTaskStatusProjector(),
    private readonly returnedTasks?: ReturnedTaskSettler,
    private readonly strandedPolicy: StrandedTaskPolicy = new StrandedTaskPolicy(),
    private readonly activeRecoveries: ActiveContainerRecoveryRegistry = ActiveContainerRecoveryRegistry.shared,
    private readonly strandedResults: StrandedTaskResultBuilder = new StrandedTaskResultBuilder(),
    private readonly logger: AgentLivenessLogger = console,
    private readonly remoteMirrors: RemoteMirrorLivenessProbe = new RemoteMirrorLivenessProbe()) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.policy = policy;
    if (this.config.lostAfterMs <= this.config.quietAfterMs) throw new Error('lostAfterMs must be greater than quietAfterMs');
    this.containerStartupGraceMs = this.config.containerStartupGraceMs ?? Math.min(DEFAULT_CONTAINER_STARTUP_GRACE_MS, this.config.lostAfterMs);
  }
  setReadinessRecovery(recovery: { isReady(): boolean; retryNow(): Promise<void> }): void { this.readinessRecovery = recovery; }
  reconcile(): Promise<number> {
    if (this.inFlight) return this.inFlight;
    const run = this.reconcileOnce().finally(() => {
      if (this.inFlight === run) this.inFlight = undefined;
    });
    this.inFlight = run;
    return run;
  }
  private async reconcileOnce(): Promise<number> {
    if (this.readinessRecovery && !this.readinessRecovery.isReady()) void this.readinessRecovery.retryNow();
    let lost = 0;
    const jobs = await this.states.jobsBeforeReady();
    for (const job of jobs) for (const [taskIndex, task] of job.tasks.entries()) {
      if (this.remoteMirrors.isMirror(task)) continue;
      const taskKey = `${ job.jobId }#${ taskIndex }`;
      const isTab = job.visibility === 'tab' || task.visibility === 'tab' || task.promotedToTab === true;
      // A returned hidden task is terminal even when its stale durable state is
      // still parked. Settle it once no graph owns the turn; ReturnedTaskSettlement
      // independently checks live-runner ownership and preserves delivery CAS.
      if (!isTab && ReturnedTaskSettlement.isUnsettledReturn(task)) {
        if (!this.probe.graph(task)) {
          await this.returnedTasks?.settle(job.jobId, taskIndex)
            .catch(error => console.warn(`[AgentLivenessReconciler] could not settle returned task ${ job.jobId }#${ taskIndex }:`, error));
        }
        continue;
      }
      // Only open work can be lost. Finished and returned BLOCKED work (for
      // example, a contract waiting on the human's decision) is not reclassified.
      if (!this.liveTasks.isLive(task)) {
        this.strandedPolicy.clear(taskKey);
        continue;
      }
      // Parked includes agents/wait with a durable future wake. It is an
      // intentional dormant lifecycle state, not evidence of a lost runtime.
      // Tab jobs are intentionally included in liveness reconciliation below.
      if (task.status === 'parked' || (task.wakeAt !== undefined && task.wakeAt > this.clock())) continue;

      const containerLive = await this.probe.container(task);
      const lifecycleLive = this.probe.lifecycle ? await this.probe.lifecycle(task) : undefined;
      const needsStrandedContext = containerLive === false || lifecycleLive === false || task.runLocation !== 'container';
      const tabRuntimeLive = isTab && needsStrandedContext && this.probe.tabRuntime ? await this.probe.tabRuntime(task) : undefined;
      const waitingOnDecision = needsStrandedContext && this.probe.waitingForDecision ? await this.probe.waitingForDecision(task) : false;
      const startedAt = task.startedAt ?? job.createdAt;
      const containerVerdict = this.strandedPolicy.assessContainerLiveness({
        taskKey,
        task,
        isTab,
        startedAt,
        now: this.clock(),
        containerLive,
        lifecycleLive,
        tabRuntimeLive,
        waitingOnDecision,
        recovering: this.activeRecoveries.isRecovering(task.threadId),
        startupGraceMs: this.containerStartupGraceMs,
        hasLiveGraph: this.probe.graph(task),
        lastRunActivityAt: this.activity.runActivityAt(job.jobId, taskIndex),
        recentActivityMs: this.config.quietAfterMs,
      });
      if (containerVerdict) {
        const latestCheckinAt = await this.probe.lastCheckin(job.jobId, taskIndex);
        const durableActivityAt = latestCheckinAt ?? task.startedAt ?? job.createdAt;
        const finishedAt = this.clock();
        if (await this.states.transitionIfActivityUnchanged(
          job.jobId,
          taskIndex,
          durableActivityAt,
          this.strandedResults.buildPatch(job, task, taskIndex, containerVerdict.reason, finishedAt),
          { error: containerVerdict.reason, waitingOnChildren: 0 },
          async(current, candidate) => {
            const currentTask = current.tasks[taskIndex];
            if (!currentTask || currentTask.status !== 'running' || !this.liveTasks.isLive(currentTask)) return false;
            if (currentTask.wakeAt !== undefined && currentTask.wakeAt > this.clock()) return false;
            if (this.activeRecoveries.isRecovering(currentTask.threadId)) return false;
            const currentIsTab = current.visibility === 'tab' || currentTask.visibility === 'tab' || currentTask.promotedToTab === true;
            const currentContainer = await this.probe.container(currentTask);
            const currentLifecycle = this.probe.lifecycle ? await this.probe.lifecycle(currentTask) : undefined;
            const currentTabRuntime = currentIsTab && this.probe.tabRuntime ? await this.probe.tabRuntime(currentTask) : undefined;
            const currentWaitingOnDecision = this.probe.waitingForDecision ? await this.probe.waitingForDecision(currentTask) : false;
            const stillStranded = this.strandedPolicy.assessContainerLiveness({
              taskKey,
              task: currentTask,
              isTab: currentIsTab,
              startedAt: currentTask.startedAt ?? current.createdAt,
              now: this.clock(),
              containerLive: currentContainer,
              lifecycleLive: currentLifecycle,
              tabRuntimeLive: currentTabRuntime,
              waitingOnDecision: currentWaitingOnDecision,
              recovering: this.activeRecoveries.isRecovering(currentTask.threadId),
              startupGraceMs: this.containerStartupGraceMs,
              hasLiveGraph: this.probe.graph(currentTask),
              lastRunActivityAt: this.activity.runActivityAt(current.jobId, taskIndex),
              recentActivityMs: this.config.quietAfterMs,
            });
            return stillStranded !== null && candidate.tasks[taskIndex]?.status === 'error';
          },
        )) {
          this.strandedPolicy.clear(taskKey);
          this.logger.warn(this.strandedResults.diagnosticLogLine(job, task, taskIndex, containerVerdict.kind));
          lost++;
        }
        continue;
      }

      // Tabs stay exempt from the silence sweep unless the dead-runtime signal holds
      // (tabRuntimeLive === false). Pending decisions, unknown container state, or a
      // live/booting container also protect the task from the silence-based lost sweep.
      const exemptAsTab = isTab && tabRuntimeLive !== false;
      if (exemptAsTab || waitingOnDecision || this.probe.graph(task) || containerLive !== false || task.runLocation === 'container') continue;
      const checkinAt = await this.probe.lastCheckin(job.jobId, taskIndex);
      const checkin: AgentTaskActivityCheckin | null = checkinAt === null ? null : { createdAt: checkinAt };
      // The shared projector includes task-scoped RunActivity (jobId#taskIndex),
      // so an active model/tool turn protects this task even with stale durable timestamps.
      const lastActivityAt = this.activity.project(job, task, taskIndex, checkin).lastActivityAt;
      if (!this.policy.isLost({ createdAt: job.createdAt, startedAt,
        lastActivityAt, hasCheckin: checkinAt !== null, now: this.clock(), hasLiveGraph: false,
        isTab: exemptAsTab, isParked: (task.status as string) === 'parked' || (task.wakeAt !== undefined && task.wakeAt > this.clock()),
        lostAfterMs: this.config.lostAfterMs })) continue;
      // RunActivity is process-local and intentionally absent from the repository CAS.
      // Re-read it at transition eligibility, then give Postgres only the durable
      // baseline it can compare. A concurrent durable check-in still defeats the CAS.
      const latestCheckinAt = await this.probe.lastCheckin(job.jobId, taskIndex);
      const latestCheckin: AgentTaskActivityCheckin | null = latestCheckinAt === null ? null : { createdAt: latestCheckinAt };
      const latestActivityAt = this.activity.project(job, task, taskIndex, latestCheckin).lastActivityAt;
      const latestTabRuntime = isTab && this.probe.tabRuntime ? await this.probe.tabRuntime(task) : undefined;
      const latestExemptAsTab = isTab && latestTabRuntime !== false;
      if (!this.policy.isLost({ createdAt: job.createdAt, startedAt,
        lastActivityAt: latestActivityAt, hasCheckin: latestCheckinAt !== null, now: this.clock(),
        hasLiveGraph: this.probe.graph(task), isTab: latestExemptAsTab, isParked: (task.status as string) === 'parked'
          || (task.wakeAt !== undefined && task.wakeAt > this.clock()), lostAfterMs: this.config.lostAfterMs })) continue;
      // The repository CAS compares the latest durable check-in, then the
      // task start, then the job creation time. Keep this exact nullish
      // precedence; max() would make a newer task start mask an older check-in
      // that Postgres can still observe.
      const durableActivityAt = latestCheckinAt ?? task.startedAt ?? job.createdAt;
      const reason = `lost: no live graph or container and no activity for ${ this.config.lostAfterMs }ms`;
      const finishedAt = this.clock();
      // TODO(F-1): switch to persisted 'lost' once F-1 merges.
      if (await this.states.transitionIfActivityUnchanged(job.jobId, taskIndex, durableActivityAt,
        this.strandedResults.buildPatch(job, task, taskIndex, reason, finishedAt),
        { error: reason, waitingOnChildren: 0 },
        async(current, candidate) => {
          const currentTask = current.tasks[taskIndex];
          if (!currentTask || !['queued', 'running', 'blocked'].includes(currentTask.status) || !this.liveTasks.isLive(currentTask)) return false;
          if (currentTask.wakeAt !== undefined && currentTask.wakeAt > this.clock()) return false;
          const currentIsTab = current.visibility === 'tab' || currentTask.visibility === 'tab' || currentTask.promotedToTab === true;
          if (currentIsTab) {
            const currentTabRuntime = this.probe.tabRuntime ? await this.probe.tabRuntime(currentTask) : undefined;
            if (currentTabRuntime !== false) return false;
          }
          if (this.probe.waitingForDecision && await this.probe.waitingForDecision(currentTask)) return false;
          const currentActivity = this.activity.project(current, currentTask, taskIndex, latestCheckin).lastActivityAt;
          return this.clock() - currentActivity >= this.config.lostAfterMs && candidate.tasks[taskIndex]?.status === 'error';
        })) {
        this.strandedPolicy.clear(taskKey);
        this.logger.warn(this.strandedResults.diagnosticLogLine(job, task, taskIndex, 'inactive'));
        lost++;
      }
    }
    return lost;
  }
  start(): void { this.stop(); this.timer = setInterval(() => {
    void this.reconcile().catch(error => console.error('[AgentLivenessReconciler] reconciliation failed:', error));
  }, this.config.intervalMs); this.timer.unref?.(); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
