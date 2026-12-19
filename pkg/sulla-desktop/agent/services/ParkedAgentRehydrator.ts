// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { agentDefinitionService } from './AgentDefinitionService';
import { AgentJobTaskStatusPolicy } from './AgentJobTaskStatusPolicy';
import { DelegatedTaskIdentityRestorer } from './DelegatedTaskIdentityRestorer';
import { delegatedThreadPersistenceKey } from './DelegatedContainerKey';
import { installWorkerRoute } from './WorkerModelRouting';
import { resolveLaunchModelPrecedence } from '../languagemodels/modelPrecedence';
import { agentJobProvider } from '../app/Providers/AgentJobServiceProvider';
import { failJob } from '../tools/agents/jobRegistry';
import { agentJobLifecycle } from './AgentJobLifecycleService';

import type { AgentJob, AgentJobTask } from '../tools/agents/jobRegistry';
import type { AgentJobFailureOutcome } from '../app/Services/AgentJobService';
import type { LaunchModelPrecedence } from '../languagemodels/modelPrecedence';

export interface ParkedAgentIdentity { job: AgentJob; task: AgentJobTask; taskIndex: number; agentId: string; modelPrecedence: LaunchModelPrecedence; }
export interface TerminalDelegatedTaskIdentity { jobId: string; taskIndex: number; status: string; returned: boolean; }
export interface RuntimeWakeRecoveryClaim { jobId: string; taskIndex: number; generation: number; threadId: string }
export interface ParkedJobReader { findByTaskThread(threadId: string): Promise<AgentJob | undefined>; }
/** Whether a live in-process spawn_agent runner owns a thread's turns (AgentJobLifecycleService). */
export interface RunnerOwnership { isRunnerOwned(threadId: string): boolean; }
export interface HiddenDelegatedTaskIdentity { jobId: string; taskIndex: number; agentId: string; }
export interface AgentDefinitionReader { findBySlug(slug: string): Promise<{ enabled?: boolean; status?: string; model_choice?: import('../languagemodels/modelRoutingTypes').AgentModelChoice | null } | null>; }

/**
 * The container persistence key a rehydrated thread must reuse. A hidden task
 * first ran in-process through spawn_agent, which keys its workspace and
 * provider homes by the bare thread id; a woken turn that used the chat key
 * instead landed in a new empty workspace. Tab jobs always ran as chats, so
 * they keep the chat key (undefined here).
 */
export function delegatedContainerPersistenceKey(identity: ParkedAgentIdentity): string | undefined {
  const visibility = identity.task.visibility ?? identity.job.visibility;
  return visibility === 'tab' || !identity.task.threadId ? undefined : delegatedThreadPersistenceKey(identity.task.threadId);
}

/** Resolves a durable parked thread without ever falling back to the default persona. */
export class ParkedAgentRehydrator {
  private readonly identityRestorer: DelegatedTaskIdentityRestorer;

  constructor(
    private readonly jobs: ParkedJobReader,
    private readonly definitions: AgentDefinitionReader,
    private readonly fail: (jobId: string, error: string, taskIndex?: number) => Promise<AgentJobFailureOutcome>,
    private readonly notifyFailure: (job: AgentJob, error: string, taskIndex?: number) => void,
    private readonly taskStatusPolicy = new AgentJobTaskStatusPolicy(),
    private readonly runners: RunnerOwnership = { isRunnerOwned: () => false },
  ) {
    this.identityRestorer = new DelegatedTaskIdentityRestorer(jobs, taskStatusPolicy);
  }

  async isTerminalDelegatedThread(threadId: string): Promise<boolean> {
    return Boolean(await this.terminalDelegatedTask(threadId));
  }

  async terminalDelegatedTask(threadId: string): Promise<TerminalDelegatedTaskIdentity | undefined> {
    const job = await this.jobs.findByTaskThread(threadId);
    if (!job) return undefined;
    const taskIndex = job.tasks.findIndex(candidate => candidate.threadId === threadId);
    const task = job.tasks[taskIndex];
    if (!task) return undefined;
    const returned = task.returnedAt !== undefined;
    const terminalJob = ['stopped', 'failed', 'completed', 'done', 'returned', 'cancelled'].includes(String(job.status));
    const terminalTask = this.taskStatusPolicy.isTerminal(task.status)
      || ['done', 'returned', 'failed', 'stopped', 'cancelled'].includes(String(task.status));
    if (!returned && !terminalJob && !terminalTask) return undefined;
    return { jobId: job.jobId, taskIndex, status: task.status, returned };
  }

  /**
   * Task status, not the job-level rollup, decides whether this exact
   * thread is dormant: a sibling task left the job's own status 'running'
   * while this task individually parked, and that sibling must not hide
   * this task from rehydration (or vice versa — a sibling parking must not
   * stop a still-running task from being recognised as recovered).
   */
  async resolve(threadId: string, deliveringDecision = false, wakeClaim?: RuntimeWakeRecoveryClaim): Promise<ParkedAgentIdentity | null> {
    const job = await this.jobs.findByTaskThread(threadId);
    if (!job || ['stopped', 'failed', 'completed'].includes(job.status)) return null;
    const taskIndex = job.tasks.findIndex(task => task.threadId === threadId);
    const task = job.tasks[taskIndex];
    const matchesWakeClaim = Boolean(wakeClaim && job.status === 'running' && job.visibility !== 'tab' && task &&
      task.status === 'running' && !task.returnedAt && (task.visibility ?? job.visibility) !== 'tab' &&
      wakeClaim.jobId === job.jobId && wakeClaim.taskIndex === taskIndex && wakeClaim.threadId === threadId &&
      wakeClaim.generation === (task.generation ?? 1));
    if (!task || (task.status !== 'parked' && !(task.status === 'running' && (deliveringDecision || Number(job.restartResumeCount) > 0 || matchesWakeClaim)))) return null;
    const agentId = String(task.agentId || job.parentAgentId || '').trim();
    const definition = agentId ? await this.definitions.findBySlug(agentId) : null;
    if (!agentId || !definition || !definition.enabled || definition.status === 'archive') {
      const message = `Agent "${ agentId || '(missing)' }" was removed or disabled; this parked job cannot wake.`;
      const failure = await this.fail(job.jobId, message, taskIndex);
      if (failure.recorded) this.notifyFailure(job, message, failure.jobTerminal ? undefined : taskIndex);
      throw new Error(message);
    }
    let modelPrecedence: LaunchModelPrecedence;
    try {
      modelPrecedence = resolveLaunchModelPrecedence({
        override: { provider: task.provider, model: task.model, effort: task.effort },
        workerModelRoute: task.workerModelRoute,
        agentChoice: definition.model_choice,
      });
    } catch (error) {
      const provider = String(task.provider ?? '').trim() || 'unknown';
      const model = String(task.model ?? '').trim() || 'unspecified';
      const message = `Agent "${ agentId }" has an invalid saved model override "${ provider }/${ model }"; this parked job cannot wake. ${(error as Error).message}`;
      const failure = await this.fail(job.jobId, message, taskIndex);
      if (failure.recorded) this.notifyFailure(job, message, failure.jobTerminal ? undefined : taskIndex);
      throw new Error(message);
    }
    return { job, task, taskIndex, agentId, modelPrecedence };
  }

  /**
   * A hidden delegated task that is mid-run (queued/running, not returned, job
   * not terminal). Such a thread belongs to its runner (or to a restart/decision
   * recovery turn); resolve() deliberately returns null for it, so a caller
   * must not treat "no parked identity" as "ordinary chat" and start a turn
   * as some other agent on it.
   */
  async runningHiddenTask(threadId: string): Promise<HiddenDelegatedTaskIdentity | undefined> {
    const job = await this.jobs.findByTaskThread(threadId);
    if (!job || ['stopped', 'failed', 'completed', 'done', 'returned', 'cancelled'].includes(String(job.status))) return undefined;
    const taskIndex = job.tasks.findIndex(task => task.threadId === threadId);
    const task = job.tasks[taskIndex];
    if (!task || task.returnedAt !== undefined || (task.visibility ?? job.visibility) === 'tab') return undefined;
    if (!['queued', 'running'].includes(String(task.status))) return undefined;
    // After a restart resolve() rehydrates a running task itself (restartResumeCount).
    if (Number(job.restartResumeCount) > 0) return undefined;
    return { jobId: job.jobId, taskIndex, agentId: String(task.agentId || job.parentAgentId || '').trim() };
  }

  /**
   * Restores the durable task identity onto a dormant thread's state. Returns
   * false and changes nothing when a live runner owns the thread: that state is
   * the runner's (it controls delegatedRunActive, its route and its persona),
   * and the caller must route its input into the runner instead.
   */
  apply(state: any, identity: ParkedAgentIdentity): boolean {
    if (identity.task.threadId && this.runners.isRunnerOwned(identity.task.threadId)) return false;
    const precedence = identity.modelPrecedence;
    installWorkerRoute(state, precedence.workerModelRoute, { jobId: identity.job.jobId, taskIndex: identity.taskIndex, generation: identity.task.generation });
    // The graph is recreated with the saved persona, but the restored state can
    // still carry the parent chat channel as its legacy identity. Keep the
    // durable task identity explicit so container labels, capabilities, Files
    // actors, and audit records do not silently fall back to `sulla-desktop`.
    state.metadata.agentId = identity.agentId;
    state.metadata.isSubAgent = true;
    state.metadata.modelSlot = 'primary';
    state.metadata.subAgentDepth = Number(identity.task.depth) || 1;
    state.metadata.modelDecisionTask = { jobId: identity.job.jobId, taskIndex: identity.taskIndex, generation: identity.task.generation ?? 1, threadId: identity.task.threadId };
    state.metadata.modelDecision = identity.task.modelDecision ?? { requested: precedence.requested, ran: null, step: precedence.step, ...(precedence.reason ? { reason: precedence.reason } : {}) };
    this.identityRestorer.restore(state, identity.job, identity.taskIndex);
    if (identity.task.modelOverride) state.metadata.modelOverride = identity.task.modelOverride;
    else delete state.metadata.modelOverride;
    if (identity.task.inheritedModel && !precedence.workerModelRoute && precedence.step !== 'override') state.metadata.inheritedResumeModel = { ...identity.task.inheritedModel };
    else delete state.metadata.inheritedResumeModel;
    state.metadata.agentId = identity.agentId;
    state.metadata.delegatedGeneration = identity.task.generation ?? 1;
    state.metadata.delegatedTaskIndex = identity.taskIndex;
    state.metadata.productOwnerWorkflowStep = identity.task.workflowStep;
    state.metadata.workflowParentChannel = identity.job.parentChannel;
    state.metadata.delegatedRunActive = false;
    const persistenceKey = delegatedContainerPersistenceKey(identity);
    if (persistenceKey) state.metadata.containerPersistenceKey = persistenceKey;
    state.metadata.agent = {
      ...(state.metadata.agent ?? {}),
      ...(identity.task.provider ? { provider: identity.task.provider } : {}),
      ...(identity.task.model ? { model: identity.task.model } : {}),
      ...(identity.task.effort !== undefined ? { effort: identity.task.effort } : {}),
      ...(identity.task.runLocation ? { runLocation: identity.task.runLocation } : {}),
    };
    return true;
  }
}

export const parkedAgentRehydrator = new ParkedAgentRehydrator(
  agentJobProvider.jobs,
  agentDefinitionService,
  failJob,
  (job, error, taskIndex) => {
    if (!job.parentChannel || !job.parentThreadId) return;
    void import('./AgentCompletionInbox').then(({ enqueueAgentCompletion }) => enqueueAgentCompletion(job.parentChannel!, job.parentThreadId!, taskIndex === undefined
      ? { jobId: job.jobId, taskIndex: -1, results: [], failureReason: error }
      : { jobId: job.jobId, taskIndex, results: [], notice: `[sub-agent task ${ taskIndex } of job ${ job.jobId } failed to resume] ${ error }\n\nThis task is marked failed; sibling tasks retain their own status.` }));
  },
  new AgentJobTaskStatusPolicy(),
  // Lazy: the lifecycle singleton is only read when apply() runs, never at import.
  { isRunnerOwned: threadId => agentJobLifecycle.isRunnerOwned(threadId) },
);
