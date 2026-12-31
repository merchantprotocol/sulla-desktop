// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { newerBuiltinAgentSlug } from '../../../shared/agentJobNames';
import { DeferredStallInput } from '../../app/Services/DeferredStallInput';
import { BaseTool, ToolResponse } from '../base';
import { extractAgentTurnOutcome } from './agentTurnOutcome';
import {
  assertContractSchema,
  contractFooter,
  normalizeContract,
  type AgentContractSpec,
} from './contract';
import { deliverJobCompletion, returnedJobResult } from './jobDelivery';
import { emitSubAgentExchange } from './jobExchange';
import {
  completeJob,
  createJob,
  failJob,
  findTaskByThread,
  getRunningWorkerCount,
  getJob,
  getTaskAbortSignal,
  markCompletionDelivered,
  recordTaskCompletionOnce,
  stoppedTaskResult,
  MAX_SUBAGENT_DEPTH,
  resolveAgentDepth,
  updateJobTask,
} from './jobRegistry';
import { agentJobLifecycle } from '../../services/AgentJobLifecycleService';
import { AgentJobTaskStatusPolicy } from '../../services/AgentJobTaskStatusPolicy';
import { agentWaitProvider } from '../../services/AgentWaitServices';
import { AgentWaitRequest } from '../../services/AgentWaitRequest';
import { QuotaWaitParkingPolicy } from '../../services/QuotaWaitParkingPolicy';
import { DelegatedTurnSettlementPolicy, MissingContractAfterReminderError } from '../../services/DelegatedTurnSettlementPolicy';
import { DelegatedFreshTurnRunner } from '../../services/DelegatedFreshTurnRunner';
import { DelegatedDescendantCounter } from '../../services/DelegatedDescendantCounter';
import { DelegatedPendingInputProbe } from '../../services/DelegatedPendingInputProbe';
import { DelegatedSilentTurnTracker } from '../../services/DelegatedSilentTurnTracker';
import { isPendingSteer, markSteerDelivered, pendingSteers } from '../../utils/steerChannel';
import { ManagerCompletionInboxReturn } from '../../services/ManagerCompletionInboxReturn';
import { ResumeLaunchRecovery } from '../../services/ResumeLaunchRecovery';
import { StalledWorkBlockerReporter } from '../../services/StalledWorkBlockerReporter';
import { NoProgressParkDeadline } from '../../services/NoProgressParkDeadline';
import { NoProgressParkNotifier } from '../../services/NoProgressParkNotifier';
import { RunnerTaskSettlement } from '../../services/RunnerTaskSettlement';
import { threadSlug } from './threadSlug';
import { DEFAULT_AGENT_RUN_LOCATION } from '../../database/models/AgentDefinitionModel';
import {
  delegationSituation,
  delegationTaskId,
  safeFinishDelegation,
  safeMarkDelegationsDelivered,
  safeRejectDelegation,
  safeStartDelegation,
  type AgentDelegationStart,
} from '../../database/models/AgentDelegationModel';
import { saveThreadState } from '../../nodes/ThreadStateStore';
import { combineAborts } from '../../services/AbortService';
import { hasQueuedAgentCompletions, notifyAgentCompletionsReady, requeueAgentCompletionQuietly, takeAgentCompletions } from '../../services/AgentCompletionInbox';
import { agentDefinitionService } from '../../services/AgentDefinitionService';
import { ActiveContainerRecoveryRegistry } from '../../app/Services/ActiveContainerRecoveryRegistry';
import { DelegatedContainerLifecycleSession } from './DelegatedContainerLifecycleSession';
import { agentExecutionReadiness, executionAbort } from '../../services/AgentExecutionReadiness';
import { DelegatedTurnPreparer } from '../../services/DelegatedTurnPreparer';
import { DelegatedWakeSettlementPolicy } from '../../services/DelegatedWakeSettlementPolicy';
import { FailedManagerCompletionRerouter } from '../../services/FailedManagerCompletionRerouter';
import { trackHiddenAgentRun } from '../../services/HiddenAgentRuns';
import { HiddenAgentTaskRunner } from '../../services/HiddenAgentTaskRunner';
import { budgetPolicyService } from '../../services/BudgetPolicyService';
import { SystemTurnTimingClock, TurnTiming, TurnTimingOutcomePolicy } from '../../services/TurnTiming';
import { TurnTimingRouteLabel } from '../../services/TurnTimingRouteLabel';
import { cliPinnedModelId } from '../../languagemodels/ModelTierResolver';
import { workerModelRouting, installWorkerRoute } from '../../services/WorkerModelRouting';
import { RunActivity } from '../../services/RunActivity';
import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';
import { JobLineageRootChatThreadFinder, TabVisibilityResolver, type TabVisibilityDecision } from '../../services/TabVisibilityResolver';
import { AgentTabForegroundPolicy, type AgentTabForegroundOutcome } from '../../services/AgentTabForegroundPolicy';
import { resolveAgentIdentity } from '../../utils/agentIdentity';
import { AgentTaskLastStateSnapshot, AgentTaskWorkspaceInspector } from '../../app/Services/AgentTaskOperationalSnapshot';
import { AgentJobTerminalErrorFormatter } from '../../app/Services/AgentJobTerminalErrorFormatter';
import { ContainerWorkspaceSeedRequest } from '../../services/ContainerWorkspaceSeedRequest';
import { currentAgentContainerRuntime } from '../../services/AgentContainerRuntimeRegistry';
import { HeartbeatLineage } from '../../services/HeartbeatLineage';
import { LaunchWorkspaceDecider } from '../../services/workspaces/LaunchWorkspaceDecider';
import { LegacyTaskWorkspaceMode } from '../../services/workspaces/LegacyTaskWorkspaceMode';
import { SharedWorkspaceHolderEvidence } from '../../services/workspaces/SharedWorkspaceHolderEvidence';
import { TaskWorkspacePin, type PinnedWorkspaceMode } from '../../services/workspaces/TaskWorkspacePin';
import { WorkspacePromptNote } from '../../services/workspaces/WorkspacePromptNote';
import { WorkspaceDetachPolicy } from '../../services/workspaces/WorkspaceDetachPolicy';

import { effectiveAgentRunLocation } from '@pkg/backend/sullaRuntime/state';
import Logging from '@pkg/utils/logging';

import type { AgentJob, AgentJobResult, AgentJobTask, AgentJobVisibility } from './jobRegistry';
import type { AgentContainerLifecycleRun } from '../../services/AgentContainerLauncher';
import type { WorkspaceNeed } from '../../services/workspaces/WorkspaceNeedPolicy';
import { WorkspaceLaunchFieldsValidator, type WorkspaceLaunchFields } from './WorkspaceLaunchFieldsValidator';
import type { ResultReference } from '../../../shared/agentResults/AgentResultCard';
import type { WorkerModelRoute } from '../../languagemodels/workerModelBindings';
import type { ModelDecision } from '../../languagemodels/modelPrecedence';
import type { RoutableAgent } from '../../services/ChatAgentRouting';
import { ModelOverrideRefusal } from '../../languagemodels/ModelOverrideRefusal';
import { DelegatedTurnScope } from '../../services/AmbientAgentScope';
import { HiddenTaskLauncher, type HiddenTaskLaunchRequest } from '../../app/Services/HiddenTaskLauncher';
import { RemoteDeviceDirectory, type RemoteDeviceSummary } from '../../app/Services/remoteJobs/RemoteDeviceDirectory';
import { RemoteSpawnDispatcher } from '../../app/Services/remoteJobs/RemoteSpawnDispatcher';
import { MacLinkPort } from '../../app/Services/remoteJobs/MacLinkPort';

export function childAbortForJob(asyncJob: boolean, parentAbort: any, taskAbortSignal?: AbortSignal) {
  return asyncJob ? combineAborts(undefined, taskAbortSignal) : combineAborts(parentAbort, taskAbortSignal);
}

// No open-tab cap: how many children run at once is steered by agent prompts,
// never blocked in code (Jonathon, 2026-10-11). Nesting depth IS capped — see
// MAX_SUBAGENT_DEPTH in jobRegistry (Jonathon, 2026-11-02).
const MAX_TASKS = 10;

async function trackingService() { return (await import('./link_result')).resultTrackingService() }

const CONTRACT_REMINDER = '[Return contract reminder]\nYou ended your turn without returning your contract. ' +
  'Call `agents/return_result` now with a result that matches the contract in your brief. ' +
  'If you cannot finish, return what you have and say why.';

type DelegatedWorkflowStep = import('../../../shared/productOwnerWorkflow').DelegatedWorkflowStep;

export interface SpawnTask {
  inputProducerId?: string;
  workflowStep?: DelegatedWorkflowStep;
  followUpOf?:    ResultReference;
  implementationSource?: ResultReference;
  agentId?:   string;
  model?: string;
  effort?:        string;
  provider?: string;
  runLocation?: 'vm' | 'container' | 'remote';
  targetDevice?: string;
  /** Per-launch "Run sandboxed" override: true = own private container, false = shared repo workspace. */
  sandboxed?: boolean;
  /** Per-launch repo for a shared workspace: GitHub owner/name or github.com URL. */
  repo?:      string;
  /** Per-launch branch in that repo; requires repo. */
  branch?:    string;
  /** Per-launch workspace need override: code or none. */
  workspace?: WorkspaceNeed;
  /** Alias for agentId — the database-backed custom agent slug.
   *  Accepted because callers routinely reach for "agentName"; resolved to the
   *  same selector so a natural-but-wrong key no longer silently no-ops. */
  agentName?: string;
  prompt:     string;
  label?:     string;
  /** Optional legacy task correlation id. */
  projectTaskId?: string;
  /** Clean Git checkout inside the live caller container; never a VM /mnt/worktrees path. */
  workspacePath?: string;
  /** What the child must return. Omit for the default {status, summary, output}. */
  contract?:   unknown;
  /** 'hidden' (default) runs in the background; 'tab' opens a live chat tab. */
  visibility?: AgentJobVisibility;
  /**
   * Tab only: ask for the one fleet-wide agent foreground tab, with a reason.
   * Model input never sets focus directly; AgentTabForegroundPolicy decides.
   */
  foreground?: { reason?: string };
  /** Shorthand for `foreground: { reason }`. */
  foregroundReason?: string;
  /** Legacy: treated as a foreground request with no reason (refused; the tab opens in the background). */
  focus?:      boolean;
  /** Internal launch metadata populated during validation. */
  modelDecision?: ModelDecision;
  modelOverride?: { provider: string; model: string; connections?: Record<string, string> };
}

interface LaunchedTab {
  jobId:         string;
  contractId:    string;
  childThreadId: string;
  agentId:       string;
  title:         string;
  status:        string;
  deduplicated?: boolean;
  /** Present only when the task asked for the foreground: granted, or why it opened in the background. */
  foreground?:   AgentTabForegroundOutcome;
}

/** Projects tasks the calling graph already owns (its parent job). */


/** The agent-config selector for a task: agentId, or its agentName alias. */
function taskAgentSelector(task: SpawnTask): string | undefined {
  const sel = task.agentId || task.agentName;
  return typeof sel === 'string' && sel.trim() ? sel.trim() : undefined;
}

/** The agent graph a hidden task actually runs as; its worker mapping must belong to the same identity. */
export function taskGraphAgentChannel(task: Pick<SpawnTask, 'agentId' | 'agentName' | 'model'>, parentChannel: string): string {
  return taskAgentSelector(task as SpawnTask) || (typeof task.model === 'string' && task.model.trim() ? 'sulla-desktop' : parentChannel);
}

type ParentTaskLookup = (threadId: string) => Promise<{
  job: { parentThreadId?: string; parentJobDetached?: boolean; status?: string; tasks?: Array<{ status?: string }> };
  taskIndex: number;
} | undefined>;

/** Carries browser identity through delegated state, resolving legacy parents through the saved job lineage. */
export class SpawnAgentBrowserIdentity {
  async apply(parent: Record<string, unknown>, child: Record<string, unknown>, input: {
    parentThreadId?: string;
    executionThreadId: string;
    jobId?: string;
    taskIndex: number;
  }, findTask: ParentTaskLookup): Promise<void> {
    const directRoot = this.firstText(parent.rootThreadId, parent.parentConversationId);
    const parentThreadId = input.parentThreadId ?? this.firstText(parent.threadId, parent.conversationId) ?? input.executionThreadId;
    child.rootThreadId = directRoot ?? await this.rootFromLineage(parentThreadId, this.firstText(parent.managerThreadId), findTask);
    child.executionThreadId = input.executionThreadId;
    if (input.jobId) child.delegatedJobId = input.jobId;
    child.delegatedTaskIndex = input.taskIndex;
  }

  private async rootFromLineage(parentThreadId: string, managerThreadId: string | undefined, findTask: ParentTaskLookup): Promise<string> {
    const initialThreadId = parentThreadId.trim();
    let cursor = initialThreadId;
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const parentTask = await findTask(cursor);
      const ownerTask = parentTask?.job.tasks?.[parentTask.taskIndex];
      if (parentTask && ownerTask?.status && parentTask.job.status &&
        new AgentJobTaskStatusPolicy().isCompletedDelegatedOwner(parentTask.job.status, ownerTask.status)) {
        return cursor;
      }
      const parentThread = this.firstText(parentTask?.job.parentThreadId);
      if (parentTask?.job.parentJobDetached && parentThread) return parentThread;
      if (!parentThread || visited.has(parentThread)) {
        // Legacy worker metadata can still carry its direct manager thread even
        // after the durable job row was pruned. Prefer it only when the first
        // lookup missed; a traversed chain's discovered root is authoritative.
        return cursor === initialThreadId && managerThreadId ? managerThreadId : cursor;
      }
      cursor = parentThread;
    }
    return cursor || managerThreadId || parentThreadId;
  }

  private firstText(...values: unknown[]): string | undefined {
    const value = values.find(candidate => typeof candidate === 'string' && candidate.trim());
    return typeof value === 'string' ? value.trim() : undefined;
  }
}

/** Per-task outcome of the visibility decision: what was asked and what actually runs. */
interface TabPlan {
  decision: TabVisibilityDecision;
  /** The agent a visible tab would open with (only set for a tab decision). */
  routable?: RoutableAgent;
}

// A `visibility: "tab"` task opens a live chat tab in the BACKGROUND: it never
// becomes the active tab unless it asks for `foreground.reason` and wins the
// one fleet-wide foreground lease. The tab closes when its job returns or is
// stopped, and after 30 minutes unused (renderer AgentTabIdleReaper).
// `allowVisibleTabs` is the code-only kill switch (never from tool input). A
// requested "tab" that can't open is downgraded by TabVisibilityResolver, and
// the downgrade is recorded on the response and the task, never silent.
export class SpawnAgentWorker extends BaseTool {
  /** The prompt note of a per-agent container run; a shared run replaces it with its worktree note. */
  static readonly CONTAINER_WORKSPACE_NOTE = WorkspacePromptNote.CONTAINER;
  private static readonly HEARTBEAT_SINGLETON_REJECTION = 'Heartbeat is a singleton; message it with <channel:heartbeat> instead of spawning it.';
  private readonly workerRoutes = new WeakMap<SpawnTask, WorkerModelRoute>();
  private readonly modelDecisions = new WeakMap<SpawnTask, ModelDecision>();
  private readonly modelOverrides = new WeakMap<SpawnTask, { provider: string; model: string; connections?: Record<string, string> }>();
  private readonly inlineAcceptanceSources = new WeakMap<SpawnTask, ResultReference & { digest: string }>();
  private readonly inlineReviewDigests = new WeakMap<SpawnTask, string>();
  private readonly workspaceLaunchFields = new WeakMap<SpawnTask, WorkspaceLaunchFields>();
  private readonly workspaceInspector: AgentTaskWorkspaceInspector;
  private readonly lastStateSnapshot: AgentTaskLastStateSnapshot;
  private readonly terminalErrors: AgentJobTerminalErrorFormatter;
  name = '';
  description = '';

  /** Code-only kill switch for visible tabs. Agents can't set it: tool input never reaches it. */
  allowVisibleTabs = true;
  private readonly foregroundOutcomes = new WeakMap<SpawnTask, AgentTabForegroundOutcome>();
  private readonly heartbeatLineage = new HeartbeatLineage();
  private readonly remoteDevices: RemoteDeviceDirectory;
  private readonly remoteSpawns: RemoteSpawnDispatcher;

  constructor(
    private readonly turnPreparer = new DelegatedTurnPreparer(),
    private readonly tabVisibility = new TabVisibilityResolver(new JobLineageRootChatThreadFinder(findTaskByThread)),
    private readonly runnerSettlement = new RunnerTaskSettlement({
      recordTaskCompletionOnce: (jobId, taskIndex, result) => recordTaskCompletionOnce(jobId, taskIndex, result),
      getJob:                   jobId => getJob(jobId),
      deliver:                  (job, results, taskIndex, failureReason) => deliverJobCompletion(job, results, taskIndex, failureReason),
    }),
    workspaceInspector = new AgentTaskWorkspaceInspector(),
    lastStateSnapshot = new AgentTaskLastStateSnapshot(),
    terminalErrors = new AgentJobTerminalErrorFormatter(),
    private readonly workspaceSeedRequest = new ContainerWorkspaceSeedRequest(currentAgentContainerRuntime),
    private readonly workspaceLaunchFieldsValidator = new WorkspaceLaunchFieldsValidator(),
    private readonly workspacePin = new TaskWorkspacePin(new LaunchWorkspaceDecider(agentDefinitionService), { update: (jobId, taskIndex, patch) => updateJobTask(jobId, taskIndex, patch) }),
    private readonly workspaceNote = new WorkspacePromptNote(),
    private readonly legacyWorkspaceMode = new LegacyTaskWorkspaceMode(),
    private readonly sharedHolderEvidence = new SharedWorkspaceHolderEvidence(),
    private readonly foregroundPolicy = new AgentTabForegroundPolicy(),
    remoteDevices?: RemoteDeviceDirectory,
    remoteSpawns?: RemoteSpawnDispatcher,
  ) {
    super();
    this.workspaceInspector = workspaceInspector;
    this.lastStateSnapshot = lastStateSnapshot;
    this.terminalErrors = terminalErrors;
    this.remoteDevices = remoteDevices ?? new RemoteDeviceDirectory(() => MacLinkPort.instance());
    this.remoteSpawns = remoteSpawns ?? new RemoteSpawnDispatcher({
      devices: this.remoteDevices,
      links: agentJobProvider.remoteJobLinks,
      jobs: agentJobProvider.service,
      runtime: agentJobProvider.runtime,
      delivery: agentJobProvider.delivery,
      startRemoteJobs: () => agentJobProvider.startRemoteJobs(),
      link: () => MacLinkPort.instance(),
    });
  }

  /** Validated repo/branch/workspace for the job record; launches and dormant wakes decide the workspace from them. */
  private jobTaskWorkspaceFields(task: SpawnTask): Pick<AgentJobTask, 'workspaceRepo' | 'workspaceBranch' | 'workspaceNeed'> {
    const fields = this.workspaceLaunchFields.get(task);
    return {
      ...(fields?.repo !== undefined ? { workspaceRepo: fields.repo } : {}),
      ...(fields?.branch !== undefined ? { workspaceBranch: fields.branch } : {}),
      ...(fields?.workspace !== undefined ? { workspaceNeed: fields.workspace } : {}),
    };
  }

  /** A wake wait that also ends when a no_progress_park safety deadline passes. */
  private withDeadline(stop: AbortSignal | undefined, deadline: AbortSignal): AbortSignal {
    return stop ? AbortSignal.any([stop, deadline]) : deadline;
  }

  private async operationalSnapshot(workspacePath: string | undefined, state: unknown, containerWorkspace = false): Promise<{
    branch?: string;
    lastState: ReturnType<AgentTaskLastStateSnapshot['capture']>;
  }> {
    const branch = containerWorkspace ? undefined : await this.workspaceInspector.branch(workspacePath);
    return { ...(branch ? { branch } : {}), lastState: this.lastStateSnapshot.capture(state) };
  }

  private async appendQuotaWaitNotice(state: any, policy: QuotaWaitParkingPolicy,
    context: import('../../services/QuotaWaitParkingPolicy').QuotaWaitContext, stillWaiting: boolean): Promise<void> {
    const previous = state.metadata.quotaWaitNotice as { episode?: string } | undefined;
    const episode = policy.noticeEpisode(context, previous?.episode);
    const text = policy.statusText(context, stillWaiting);
    if (!context.quiet) state.metadata.quotaWaitNotice = { episode, at: Date.now() };
    state.metadata.agent = { ...(state.metadata.agent ?? {}), status: 'blocked', blocker_reason: context.statusText };
    state.metadata.waitingForUser = false;
    if (!context.quiet && (stillWaiting || previous?.episode !== episode)) {
      state.messages.push({ role: 'assistant', content: text, metadata: { nodeId: 'agent', kind: 'quota_wait', timestamp: Date.now() } });
      await saveThreadState(state);
    }
  }

  private assertDeduplicatedEffort(tasks: SpawnTask[], existing: AgentJobTask[]): void {
    tasks.forEach((task, index) => {
      const route = this.workerRoutes.get(task);
      const exact = route?.requestedModel;
      if (exact && route) {
        const saved = existing[index]?.workerModelRoute;
        const pin = saved?.candidates[saved.selected];
        if (saved?.agentId !== route.agentId || saved?.candidates.length !== 1 ||
            pin?.provider !== exact.provider || pin.model !== exact.model || pin.effort !== exact.effort ||
            saved.connections?.[exact.provider] !== route.connections?.[exact.provider]) {
          throw new Error('An existing job with this label has a different approved model or account. Use a new task label.');
        }
      }
      if (task.effort !== undefined && (existing[index]?.effort !== task.effort || existing[index]?.model !== task.model?.trim())) {
        throw new Error('An existing job with this label has a different model or effort. Use a new task label to request a new run.');
      }
    });
  }

  private response(payload: Record<string, unknown>, successBoolean = true): ToolResponse {
    return { successBoolean, responseString: JSON.stringify(payload, null, 2), result: payload };
  }

  /** Reuse the canonical spawn path from compatibility wrappers. */
  public runValidated(input: any, state?: any): Promise<ToolResponse> {
    if (state) this.setState(state);

    return this._validatedCall(input);
  }

  /** Delegation-log row for one task of this call (outcome log for routing). */
  private delegationFor(task: SpawnTask, extra: Partial<AgentDelegationStart> = {}): AgentDelegationStart {
    const metadata = this.state?.metadata;
    const parentChannel = metadata?.wsChannel || 'sulla-desktop';
    return {
      via:            'spawn_agent',
      parentAgentId:  resolveAgentIdentity(metadata) || parentChannel,
      parentThreadId: metadata?.threadId ?? null,
      childAgentId:   taskAgentSelector(task) || parentChannel,
      taskId:         delegationTaskId(task.projectTaskId, metadata),
      situation:      delegationSituation(this.state?.messages),
      brief:          typeof task.prompt === 'string' ? task.prompt : '',
      ...extra,
    };
  }

  private async rejectTasks(tasks: SpawnTask[], reason: string): Promise<void> {
    await Promise.all(tasks.map(task => safeRejectDelegation(this.delegationFor(task), reason)));
  }

  /**
   * Only an explicit agentId/agentName can target Heartbeat. A task with no
   * selector inherits its parent's channel, so checking the inherited channel
   * would block Heartbeat itself from delegating default workers.
   */
  private async isHeartbeatSpawnTarget(task: SpawnTask): Promise<boolean> {
    const selector = taskAgentSelector(task);
    if (!selector) return false;
    if (selector === 'heartbeat') return true;
    const definition = await agentDefinitionService.findBySlug(selector);
    if (!definition) return false;
    const definitionChannel = (definition as typeof definition & { channel?: unknown }).channel;
    return definition.slug === 'heartbeat'
      || definitionChannel === 'heartbeat'
      || definition.config?.channel === 'heartbeat';
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    // ── Validate tasks ──────────────────────────────────────────
    const tasks: SpawnTask[] = Array.isArray(input.tasks) ? input.tasks.map((task: SpawnTask) => ({ ...task })) : input.tasks;

    if (!Array.isArray(tasks) || tasks.length === 0) {
      return {
        successBoolean: false,
        responseString: 'tasks is required and must be a non-empty array of { prompt, agentId?, label?, contract?, visibility? } objects.',
      };
    }

    const parentChannel = (this.state)?.metadata?.wsChannel || 'sulla-desktop';
    const remoteTargets = new Map<SpawnTask, RemoteDeviceSummary>();
    for (const task of tasks) {
      if (task.targetDevice === undefined) continue;
      if (typeof task.targetDevice !== 'string') return { successBoolean: false, responseString: 'targetDevice must be a paired deviceId or exact name from agents/list_paired_devices.' };
      const resolution = this.remoteDevices.resolve(task.targetDevice);
      if (!resolution.ok) return { successBoolean: false, responseString: resolution.error };
      if (resolution.device.self) { delete task.targetDevice; continue; }
      if (task.visibility !== undefined && task.visibility !== 'hidden') return { successBoolean: false, responseString: 'Remote targetDevice tasks must use visibility:"hidden"; paired devices do not open local tabs.' };
      if (task.workspacePath !== undefined && !this.workspaceSeedRequest.omitted(task.workspacePath)) return { successBoolean: false, responseString: 'Remote targetDevice tasks cannot set workspacePath; the executor device owns its workspace.' };
      const unsupported = Object.entries({
        effort: task.effort,
        sandboxed: task.sandboxed,
        repo: task.repo,
        branch: task.branch,
        workspace: task.workspace,
        projectTaskId: task.projectTaskId,
        workflowStep: task.workflowStep,
        followUpOf: task.followUpOf,
        implementationSource: task.implementationSource,
        foreground: task.foreground,
        foregroundReason: task.foregroundReason,
        focus: task.focus,
      }).find(([, value]) => value !== undefined)?.[0];
      if (unsupported) return { successBoolean: false, responseString: `Remote targetDevice tasks do not support ${unsupported}; only agentId, label, prompt, contract, model, provider and runLocation are forwarded.` };
      if (task.agentName !== undefined) {
        if (typeof task.agentName !== 'string' || !task.agentName.trim()) return { successBoolean: false, responseString: 'Remote agentName must be a non-empty string; use agentId.' };
        task.agentId ??= task.agentName;
        delete task.agentName;
      }
      remoteTargets.set(task, resolution.device);
    }
    for (const task of tasks) {
      if (remoteTargets.has(task)) continue;
      if (await this.isHeartbeatSpawnTarget(task)) {
        await this.rejectTasks([task], SpawnAgentWorker.HEARTBEAT_SINGLETON_REJECTION);
        return { successBoolean: false, responseString: SpawnAgentWorker.HEARTBEAT_SINGLETON_REJECTION };
      }
    }

    const { agentLaunchPauseService } = await import('../../services/AgentLaunchPauseService');
    if (await agentLaunchPauseService.isPaused()) {
      await this.rejectTasks(tasks, 'Jonathon has paused all agent launches from Live Agents');
      return { successBoolean: false, responseString: 'Jonathon has paused all agent launches from Live Agents' };
    }

    if (tasks.length > MAX_TASKS) {
      return {
        successBoolean: false,
        responseString: `Too many tasks (${ tasks.length }). Maximum is ${ MAX_TASKS } per call.`,
      };
    }

    // The orchestrator's own conversation thread. Jobs use this to wake the
    // parent graph with their results when they finish, so an orchestrator
    // that fired-and-forgot doesn't sit thinking its sub-agents "died".
    const parentThreadId: string | undefined = (this.state as any)?.metadata?.threadId;
    if (remoteTargets.size && input.async === false) {
      return { successBoolean: false, responseString: 'Remote targetDevice tasks are asynchronous; omit async:false or use a local target.' };
    }
    if (remoteTargets.size && !parentThreadId?.trim()) {
      return { successBoolean: false, responseString: 'Remote targetDevice tasks require a parent threadId; this workflow or run has no thread to receive state and results.' };
    }
    const plans: TabPlan[] = [];
    const callerIsHiddenJob = Number((this.state as any)?.metadata?.subAgentDepth ?? 0) > 0;

    // New jobs use the stored slug. Existing job records retain their captured selectors.
    for (const task of tasks) {
      if (remoteTargets.has(task)) continue;
      const selector = taskAgentSelector(task);
      if (!selector || !newerBuiltinAgentSlug(selector)) continue;
      const definition = await agentDefinitionService.findBySlug(selector);
      if (definition) task.agentId = definition.slug;
    }

    // A step is scoped by the canonical job owner and its root chat, never by a title.
    const actor = resolveAgentIdentity(this.state?.metadata);
    const workflowRequested = tasks.some(task => !remoteTargets.has(task) && (task.workflowStep !== undefined || task.implementationSource !== undefined || (actor === 'account-manager'
      && ['designer', 'coding-manager', 'ui-test-manager'].includes(newerBuiltinAgentSlug(taskAgentSelector(task) ?? '') ?? taskAgentSelector(task) ?? ''))));
    const workflow = parentThreadId && workflowRequested ? (await import('../../services/ProductOwnerWorkflow')).productOwnerWorkflow : undefined;
    const workflowScope = workflow && parentThreadId ? await workflow.productOwnerDelegationScope(actor, parentThreadId) : undefined;

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      if (remoteTargets.has(task)) {
        if (typeof task.prompt !== 'string' || !task.prompt.trim()) return { successBoolean: false, responseString: `Task at index ${i} is missing a "prompt" string.` };
        for (const key of ['model', 'provider', 'agentId', 'label'] as const) {
          if (task[key] !== undefined && (typeof task[key] !== 'string' || !task[key]!.trim())) return { successBoolean: false, responseString: `Remote task ${i}: ${key} must be a non-empty string.` };
        }
        if (task.runLocation !== undefined && task.runLocation !== 'vm' && task.runLocation !== 'container') return { successBoolean: false, responseString: `Remote task ${i}: runLocation must be vm or container.` };
        try { assertContractSchema(normalizeContract(task.contract)); }
        catch (error) { return { successBoolean: false, responseString: `Remote task ${i}: ${(error as Error).message}` }; }
        plans.push({ decision: { visibility: 'hidden' } });
        continue;
      }
      if (tasks[i].followUpOf !== undefined) {
        try { await (await trackingService()).validateFollowUp(tasks[i].followUpOf!, parentThreadId ?? '') } catch (error) { return { successBoolean: false, responseString: (error as Error).message } }
      }
      if (!tasks[i].prompt || typeof tasks[i].prompt !== 'string') {
        return {
          successBoolean: false,
          responseString: `Task at index ${ i } is missing a "prompt" string.`,
        };
      }

      for (const key of ['model', 'provider'] as const) {
        if (tasks[i][key] !== undefined && (typeof tasks[i][key] !== 'string' || !tasks[i][key]!.trim())) {
          return { successBoolean: false, responseString: `Task ${ i }: ${ key } must be a non-empty string.` };
        }
      }
      let configuredRoute: WorkerModelRoute | undefined;
      try {
        const task = tasks[i];
        if (task.implementationSource !== undefined && (!workflowScope?.lead || task.workflowStep !== 'acceptance')) {
          throw new Error('Use implementationSource on a Product Owner acceptance handoff.');
        }
        if (task.workflowStep !== undefined && !workflowScope) {
          throw new Error(`Cannot route workflowStep "${ task.workflowStep }" without an active Product Owner workflow scope.`);
        }
        const settings = workflowScope
          ? await workflow!.productOwnerDelegation(workflowScope, taskAgentSelector(task), task.workflowStep, task.followUpOf, task.implementationSource)
          : undefined;
        task.workflowStep = settings?.step;
        if (settings?.slug) {
          // Preserve implicit labels used by the existing spawn dedupe guard.
          task.label ||= taskAgentSelector(task) || parentChannel;
          task.agentId = settings.slug;
        }
        if (await this.isHeartbeatSpawnTarget(task)) {
          await this.rejectTasks([task], SpawnAgentWorker.HEARTBEAT_SINGLETON_REJECTION);
          return { successBoolean: false, responseString: SpawnAgentWorker.HEARTBEAT_SINGLETON_REJECTION };
        }
        configuredRoute = settings?.route
          ? await workerModelRouting.applyWorkflowRequest(settings.route, task)
          : undefined;
        const inlineSource = settings?.inlineReview ?? settings?.inlineAcceptance;
        if (settings && inlineSource) {
          const { bytes, digest } = inlineSource;
          const review = Boolean(settings.inlineReview);
          if (review) {
            if (tasks.length !== 1) throw new Error('Launch this independent inline review as a single task.');
            this.inlineReviewDigests.set(task, digest);
          }
          if (settings.inlineAcceptance) this.inlineAcceptanceSources.set(task, { ...settings.inlineAcceptance.source, digest });

          const decode = 'const r=JSON.parse(require("node:fs").readFileSync(0,"utf8")); if(!r.success) throw Error("Source unavailable"); const p=typeof r.result==="string"?JSON.parse(r.result):r.result; const b=Buffer.from(p.sourceBase64,"base64"); if(b.length!==p.byteLength||require("node:crypto").createHash("sha256").update(b).digest("hex")!==p.sha256) throw Error("Source mismatch"); process.stdout.write(b);';
          const stage = review ? 'independent review' : 'acceptance';
          task.prompt += `\n\nSaved implementation for ${ stage } (Sulla supplied)\nThe saved result is authoritative. It is ${ bytes } UTF-8 bytes, SHA-256 ${ digest }. Fetch it with the shell pipeline below. It checks the saved fingerprint before emitting raw bytes. Feed those bytes directly into any executable checks. Use the retrieved source for inspection. Ignore any copied source, prior checksums or comparisons against a transcription in the brief. Report the verified fingerprint, byte count, findings and any checks you could not run.\n\nsulla agents/check_agent_jobs '{"view":"implementation_source"}' | node -e '${ decode }'`;
        }
      } catch (error) {
        return { successBoolean: false, responseString: `Task ${ i }: ${ (error as Error).message }` };
      }
      if (tasks[i].runLocation !== undefined && tasks[i].runLocation !== 'vm' && tasks[i].runLocation !== 'container') {
        return { successBoolean: false, responseString: `Task ${ i }: runLocation must be vm or container.` };
      }
      if (tasks[i].sandboxed !== undefined && typeof tasks[i].sandboxed !== 'boolean') {
        return { successBoolean: false, responseString: `Task ${ i }: sandboxed must be true or false.` };
      }
      const workspaceFields = this.workspaceLaunchFieldsValidator.validate(tasks[i]);
      if (!workspaceFields.ok) {
        return { successBoolean: false, responseString: `Task ${ i }: ${ workspaceFields.error }` };
      }
      for (const note of workspaceFields.notes) Logging.background.warn(`[spawn_agent] Task ${ i }: ${ note }`);
      this.workspaceLaunchFields.set(tasks[i], workspaceFields.fields);
      try {
        const hasOverride = Boolean(tasks[i].model?.trim() || tasks[i].provider?.trim());
        const channel = taskGraphAgentChannel(tasks[i], parentChannel);
        const currentDefinition = await agentDefinitionService.findBySlug(channel);
        let workerRoute = configuredRoute;
        if (!workerRoute && hasOverride && currentDefinition) {
          workerRoute = await workerModelRouting.explicitTierRoute(currentDefinition, {
            provider: tasks[i].provider?.trim(), model: tasks[i].model?.trim(), effort: tasks[i].effort,
          });
        } else if (!workerRoute && !hasOverride) {
          workerRoute = await workerModelRouting.newRoute(channel);
        }
        if (workerRoute) this.workerRoutes.set(tasks[i], workerRoute);
        // Persist the validated candidate (including the tier's effort when omitted at launch).
        if (hasOverride && workerRoute?.requestedModel) Object.assign(tasks[i], workerRoute.requestedModel);
        const { resolveLaunchModelPrecedence } = await import('../../languagemodels/modelPrecedence');
        const precedence = resolveLaunchModelPrecedence({
          override: { provider: tasks[i].provider, model: tasks[i].model, effort: tasks[i].effort },
          workerModelRoute: workerRoute,
          agentChoice: currentDefinition?.model_choice,
        });
        const modelDecision: ModelDecision = {
          requested: precedence.requested,
          ran: null,
          step: precedence.step,
          ...(precedence.reason ? { reason: precedence.reason } : {}),
        };
        if (tasks[i].effort !== undefined && workerRoute && precedence.step === 'agent-mapping') {
          modelDecision.reason = 'Per-run effort was ignored because the saved agent mapping takes precedence.';
        }
        if (precedence.step === 'override') {
          const { modelRouter } = await import('../../languagemodels/modelRouter');
          const requested = precedence.requested!;
          try { await modelRouter.resolve('agents', precedence.choice); } catch (error) {
            throw new ModelOverrideRefusal(requested, error);
          }
          tasks[i].provider = requested.provider;
          tasks[i].model = requested.model;
          const modelOverride: { provider: string; model: string; connections?: Record<string, string> } = { provider: requested.provider, model: requested.model };
          if (workerRoute?.requestedModel) modelOverride.connections = workerRoute.connections;
          else if (requested.provider === 'grok') modelOverride.connections = await workerModelRouting.subscriptionConnections([{ provider: requested.provider, model: requested.model }]);
          this.modelOverrides.set(tasks[i], modelOverride);
        } else if (tasks[i].effort !== undefined && !workerRoute) {
          const { effectiveModelChoice } = await import('../../languagemodels/threadModelChoice');
          const { modelRouter } = await import('../../languagemodels/modelRouter');
          await modelRouter.resolve('agents', effectiveModelChoice({ effort: tasks[i].effort }));
        }
        this.modelDecisions.set(tasks[i], modelDecision);
      } catch (error) {
        return { successBoolean: false, responseString: `Task ${ i }: ${ (error as Error).message }` };
      }
      const projectTaskId = tasks[i].projectTaskId;
      if (projectTaskId !== undefined && (typeof projectTaskId !== 'string' || !projectTaskId.trim())) {
        return {
          successBoolean: false,
          responseString: `Task at index ${ i } has an invalid projectTaskId; pass a correlation id string or omit it.`,
        };
      }

      const visibility = tasks[i].visibility;
      if (visibility !== undefined && visibility !== 'hidden' && visibility !== 'tab') {
        return {
          successBoolean: false,
          responseString: `Task at index ${ i } has visibility "${ String(visibility) }"; use "hidden" (default) or "tab".`,
        };
      }

      try {
        assertContractSchema(normalizeContract(tasks[i].contract));
      } catch (err) {
        await this.rejectTasks([tasks[i]], (err as Error).message);
        return { successBoolean: false, responseString: `Task at index ${ i }: ${ (err as Error).message }` };
      }

      // Fail fast on an unresolvable agent selector. Without this the task
      // silently fell back to the PARENT persona on the subconscious model
      // (e.g. a caller passing the wrong key ran a generic sub-agent on the
      // fallback provider instead of the intended worker) — a costly no-op
      // with no signal. A missing selector is still fine for hidden tasks.
      const selector = taskAgentSelector(tasks[i]);
      const routable = visibility === 'tab' ? await this.routableTabAgent(tasks[i]) : undefined;
      const decision = await this.tabVisibility.resolve({
        requested:         visibility,
        parentThreadId,
        callerIsHiddenJob,
        agentRoutable:     routable !== undefined,
        tabLaunchEnabled:  this.allowVisibleTabs,
        callerThreadId:    parentThreadId,
      });
      if (tasks[i].workspacePath && decision.visibility === 'tab') {
        const reason = 'workspacePath seeding is unsupported for visible agent tabs; use a hidden container task.';
        await this.rejectTasks([tasks[i]], reason);
        return { successBoolean: false, responseString: `Task at index ${ i }: ${ reason }` };
      }
      plans.push({ decision, routable });

      // A downgraded tab runs hidden, so it still needs a real agent selector.
      const definition = decision.visibility === 'hidden' && selector ? await agentDefinitionService.findBySlug(selector) : undefined;
      if (decision.visibility === 'hidden' && selector && !definition) {
        await this.rejectTasks([tasks[i]], `unknown agent "${ selector }"`);
        return {
          successBoolean: false,
          responseString: `Task at index ${ i } references agent "${ selector }" but no enabled agent definition exists. Use a valid agentId (or omit it to use the default agent).`,
        };
      }

      // "" and null mean "no seed", exactly like an omitted field.
      if (this.workspaceSeedRequest.omitted(tasks[i].workspacePath)) delete tasks[i].workspacePath;
      // Refuse an unusable container seed before any worker container is created.
      if (tasks[i].workspacePath !== undefined &&
        effectiveAgentRunLocation(String(tasks[i].runLocation ?? definition?.run_location ?? DEFAULT_AGENT_RUN_LOCATION)) === 'container') {
        const seedProblem = this.workspaceSeedRequest.problem(tasks[i].workspacePath);
        if (seedProblem) {
          await this.rejectTasks([tasks[i]], seedProblem);
          return { successBoolean: false, responseString: `Task at index ${ i }: ${ seedProblem }` };
        }
      }
    }

    // ── Depth ───────────────────────────────────────────────────
    // Hidden children carry it in metadata; a tab child runs as a normal
    // chat, so its depth is read from the job that owns its thread — that
    // registry read is also why a tab can't dodge the cap by omitting it.
    const parentDepth = await resolveAgentDepth((this.state)?.metadata?.subAgentDepth, parentThreadId);
    if (remoteTargets.size && parentDepth >= 4) return { successBoolean: false, responseString: 'max cross-device sub-agent depth 4 reached.' };
    if (tasks.some(task => !remoteTargets.has(task)) && parentDepth >= MAX_SUBAGENT_DEPTH) {
      await this.rejectTasks(tasks, `max sub-agent depth ${ MAX_SUBAGENT_DEPTH } reached`);
      return {
        successBoolean: false,
        responseString: `max sub-agent depth ${ MAX_SUBAGENT_DEPTH } reached; do this yourself or return to your parent.`,
      };
    }

    const tabIndexes = tasks.map((_, index) => index).filter(index => plans[index].decision.visibility === 'tab');
    const hiddenIndexes = tasks.map((task, index) => index).filter(taskIndex => plans[taskIndex].decision.visibility === 'hidden' && !remoteTargets.has(tasks[taskIndex]));
    const hiddenTasks = hiddenIndexes.map(index => tasks[index]);
    const hiddenDecisions = hiddenIndexes.map(index => plans[index].decision);
    const decisions = plans.map(plan => plan.decision);

    const parentContext = {
      parentChannel,
      parentThreadId,
      parentAgentId: resolveAgentIdentity((this.state as any)?.metadata) || undefined,
      parentDepth,
    };
    const remoteJobs: Array<{ jobId: string; device: RemoteDeviceSummary; requestId: string; error?: string }> = [];
    for (const task of tasks) {
      const device = remoteTargets.get(task);
      if (!device) continue;
      try {
        const result = await this.remoteSpawns.dispatch({
          ...task,
          targetDevice: task.targetDevice!,
          runLocation: task.runLocation === 'vm' || task.runLocation === 'container' ? task.runLocation : undefined,
        }, parentContext);
        remoteJobs.push({ jobId: result.job.jobId, device: result.device, requestId: result.requestId, ...(result.error ? { error: result.error } : {}) });
      } catch (error) {
        remoteJobs.push({ jobId: '', device, requestId: '', error: `Remote launch could not be recorded: ${(error as Error).message}` });
      }
    }
    const remoteSuccess = remoteJobs.every(remote => !remote.error);

    // ── Tabs first: each is its own job, launched one at a time ──
    const tabs: LaunchedTab[] = [];
    for (const index of tabIndexes) {
      try {
        tabs.push(await this.launchTab(tasks[index], plans[index].routable!, parentDepth, plans[index].decision));
      } catch (err) {
        const opened = tabs.length ? ` Already opened: ${ tabs.map(tab => `${ tab.title } (${ tab.jobId })`).join(', ') }.` : '';
        const message = `Tab launch for task ${ index } failed: ${ (err as Error).message }.${ opened }`;
        if (!remoteJobs.length) return { successBoolean: false, responseString: message };
        return this.withTaskVisibility(this.response({
          mode: 'mixed', remoteJobs, ...(tabs.length ? { tabs } : {}), message,
        }, false), decisions, tasks);
      }
    }

    if (hiddenTasks.length === 0) {
      const running = await getRunningWorkerCount();
      if (tabs.length === 0) {
        const failedRemote = remoteJobs.filter(remote => remote.error).length;
        return this.withTaskVisibility(this.response({
          mode: 'remote', remoteJobs, taskCount: remoteJobs.length, agents: { running },
          message: failedRemote ? `${failedRemote} remote sub-agent task(s) failed to queue; see remoteJobs for details.` : `${remoteJobs.length} remote sub-agent task(s) queued on paired devices.`,
        }, remoteSuccess), decisions, tasks);
      }
      return this.withTaskVisibility(this.response({
          mode:          'tab',
          jobId:         tabs[0].jobId,
          contractId:    tabs[0].contractId,
          childThreadId: tabs[0].childThreadId,
          tabs,
          remoteJobs,
          agents: { running },
          message:       `${ tabs.length } agent tab(s) opened in the background. Each closes when its agent returns its contract (or after 30 minutes unused; the job keeps running); the result wakes this graph. Your <subagent_directory> shows their progress every turn.`,
      }, remoteSuccess), decisions, tasks);
    }

    let hidden: ToolResponse;
    try { hidden = await this.launchHidden(hiddenTasks, input, parentDepth, hiddenDecisions) }
    catch (error) {
      const message = `Local hidden task launch failed: ${(error as Error).message}`;
      if (!remoteJobs.length && !tabs.length) return { successBoolean: false, responseString: message };
      return this.withTaskVisibility(this.response({
        mode: 'mixed',
        ...(remoteJobs.length ? { remoteJobs } : {}),
        ...(tabs.length ? { tabs } : {}),
        message,
      }, false), decisions, tasks);
    }
    if (tabs.length === 0 && remoteJobs.length === 0) return this.withTaskVisibility(hidden, decisions, tasks);
    const hiddenResult = hidden.result && typeof hidden.result === 'object' ? hidden.result as Record<string, unknown> : {};
    return this.withTaskVisibility(this.response({
      ...hiddenResult,
      ...(tabs.length ? { tabs } : {}),
      ...(remoteJobs.length ? { remoteJobs } : {}),
      ...(!hidden.successBoolean ? { message: hidden.responseString || 'Local hidden task launch failed.' } : {}),
    }, hidden.successBoolean && remoteSuccess), decisions, tasks);
  }

  /** The agent a visible tab would open with, or undefined when it isn't routable. */
  private async routableTabAgent(task: SpawnTask): Promise<RoutableAgent | undefined> {
    const metadata = (this.state as any)?.metadata;
    const parentChannel = metadata?.wsChannel || 'sulla-desktop';
    const { resolveRoutableAgent } = await import('../../services/ChatAgentRouting');
    // Preserve inherited persona unless a model-only launch explicitly asks
    // for the built-in Sulla persona with that override.
    const inheritedSelector = metadata?.routedAgentSourceId || metadata?.agentId || parentChannel;
    return (await resolveRoutableAgent(taskAgentSelector(task) || (task.model ? 'sulla' : inheritedSelector))) ?? undefined;
  }

  /** A task's foreground outcome; a request on a hidden task is answered too, never dropped. */
  private foregroundField(task: SpawnTask, decision: TabVisibilityDecision): { foreground?: AgentTabForegroundOutcome } {
    const outcome = this.foregroundOutcomes.get(task);
    if (outcome) return { foreground: outcome };
    const requested = AgentTabForegroundPolicy.fromToolInput(task);
    if (requested === undefined || decision.visibility !== 'hidden') return {};
    return {
      foreground: {
        granted:   false,
        reason:    AgentTabForegroundPolicy.reasonOf(requested),
        message:   'This task runs hidden, so it has no tab to bring to the front.',
        decidedAt: Date.now(),
      },
    };
  }

  /** Adds each task's requested visibility and downgrade reason to the response (never silent). */
  private withTaskVisibility(response: ToolResponse, decisions: TabVisibilityDecision[], tasks: SpawnTask[] = []): ToolResponse {
    if (!response.result || typeof response.result !== 'object') return response;
    const result = {
      ...(response.result as Record<string, unknown>),
      taskVisibility: decisions.map((decision, index) => ({
        index,
        visibility: decision.visibility,
        ...(decision.requestedVisibility ? { requestedVisibility: decision.requestedVisibility } : {}),
        ...(decision.downgradeReason ? { downgradeReason: decision.downgradeReason } : {}),
        ...(tasks[index] ? this.foregroundField(tasks[index], decision) : {}),
      })),
    };
    return { ...response, result, responseString: JSON.stringify(result, null, 2) };
  }

  /**
   * One visible child: its own job (one task), its contract, a live chat tab.
   * The job stays running across turns; return_result or a stop closes it.
   * A decision that names a tabParentThreadId opens the tab under that thread
   * (the root human chat, when the caller is a hidden child).
   */
  private async launchTab(task: SpawnTask, childAgent: RoutableAgent, parentDepth: number, decision: TabVisibilityDecision): Promise<LaunchedTab> {
    const { resolveLaunchModelPrecedence } = await import('../../languagemodels/modelPrecedence');
    const launchPrecedence = resolveLaunchModelPrecedence({
      override: { provider: task.provider, model: task.model, effort: task.effort },
      workerModelRoute: this.workerRoutes.get(task),
    });
    const workerRoute = launchPrecedence.workerModelRoute;
    const modelDecision = this.modelDecisions.get(task);
    const modelOverride = this.modelOverrides.get(task);
    const { captureProviderCliSnapshot } = await import('../../../backend/providerCliUpdates');
    const providerCliSnapshot = await captureProviderCliSnapshot();
    const metadata = (this.state as any)?.metadata;
    const parentChannel = metadata?.wsChannel || 'sulla-desktop';
    const parentThreadId: string = decision.tabParentThreadId ?? metadata?.threadId;
    const parentAgentId = String(metadata?.routedAgentId ?? resolveAgentIdentity(metadata) ?? parentChannel).trim() || parentChannel;
    const contract = normalizeContract(task.contract);
    const depth = parentDepth + 1;
    const title = task.label?.trim() || childAgent.name;

    const [{ nextThreadId }, { resolveRoutableAgent }, { openAgentTab }, tabDefinition] = await Promise.all([
      import('../../services/GraphRegistry'),
      import('../../services/ChatAgentRouting'),
      import('../../services/AgentTabOpener'),
      agentDefinitionService.findBySlug(childAgent.graphAgentId),
    ]);
    const proposedChildThreadId = nextThreadId();
    const parentName = (await resolveRoutableAgent(parentAgentId))?.name ?? parentAgentId;
    const tabRunLocation = effectiveAgentRunLocation(String(task.runLocation ?? tabDefinition?.run_location ?? DEFAULT_AGENT_RUN_LOCATION)) === 'vm'
      ? 'vm' as const
      : 'container' as const;
    const tabWorkspaceFields = this.jobTaskWorkspaceFields(task);

    const job = await createJob([{
      agentId:    childAgent.graphAgentId,
      label:      title,
      followUpOf:       task.followUpOf,
      inlineReviewDigest: this.inlineReviewDigests.get(task),
      inlineAcceptanceSource: this.inlineAcceptanceSources.get(task),
      provider: task.provider, model: task.model, effort:           task.effort,
      workerModelRoute: workerRoute,
      modelDecision,
      modelOverride,
      workflowStep:     task.workflowStep,
      providerCliSnapshot,
      runLocation:      tabRunLocation,
      ...(task.sandboxed !== undefined ? { sandboxed: task.sandboxed } : {}),
      ...tabWorkspaceFields,
      ...(task.workspacePath ? { workspacePath: task.workspacePath } : {}),
      ...(tabWorkspaceFields.workspaceBranch ? { branch: tabWorkspaceFields.workspaceBranch } : {}),
      prompt:     task.prompt,
      taskId:     task.projectTaskId?.trim(),
      status:     'running',
      threadId:   proposedChildThreadId,
      startedAt:        Date.now(),
      visibility: 'tab',
      ...(decision.requestedVisibility ? { requestedVisibility: decision.requestedVisibility } : {}),
      contract,
      depth,
    }], parentChannel, parentThreadId, {
      visibility: 'tab', parentAgentId,
      dedupeLabel: task.label?.trim() || undefined,
    });

    const childThreadId = job.tasks[0]?.threadId || proposedChildThreadId;
    if (job.deduplicated) {
      this.assertDeduplicatedEffort([task], job.tasks);
      if (task.followUpOf) await (await trackingService()).link({ jobId: job.jobId, taskIndex: 0 }, { followUpOf: task.followUpOf }, parentThreadId);
      return {
        jobId: job.jobId, contractId: job.jobId, childThreadId,
        agentId: job.tasks[0]?.agentId || childAgent.graphAgentId,
        title: job.tasks[0]?.label || title, status: job.status, deduplicated: true,
      };
    }

    const delegationId = await safeStartDelegation(this.delegationFor(task, { via: 'agent_tab', childThreadId, refId: job.jobId }));

    // Background by default. Only a granted foreground lease focuses the tab.
    const placement = this.foregroundPolicy.place({ holderId: job.jobId, tabId: job.jobId, foreground: AgentTabForegroundPolicy.fromToolInput(task) });
    if (placement.foreground) {
      this.foregroundOutcomes.set(task, placement.foreground);
      await updateJobTask(job.jobId, 0, { foregroundRequest: placement.foreground }).catch(() => undefined);
    }

    try {
      await openAgentTab({
        jobId:           job.jobId,
        childThreadId,
        childAgent,
        title,
        parentThreadId,
        parentAgentId,
        parentAgentName:  parentName,
        depth,
        focus:            placement.focus,
        prompt:           `[Agent tab launched by ${ parentName }]\n\n${ task.prompt }\n\n${ contractFooter({ jobId: job.jobId, contract, visibility: 'tab' }) }`,
        activityKeys:     RunActivity.inherit(metadata, job.jobId, `${ job.jobId }#0`),
        workerModelRoute: workerRoute,
        modelDecision,
        modelOverride,
        workflowStep:     task.workflowStep,
        providerCliSnapshot,
        heartbeatLineage: this.heartbeatLineage.inheritedMarker(metadata),
        runOverrides: {
          model: task.model,
          provider: task.provider,
          effort: task.effort,
          runLocation: task.runLocation === 'vm' || task.runLocation === 'container' ? task.runLocation : undefined,
        },
      });
    } catch (err) {
      this.foregroundPolicy.release(job.jobId);
      failJob(job.jobId, (err as Error).message);
      await safeFinishDelegation(delegationId, { outcome: 'failed', detail: `error: ${ (err as Error).message }` });
      throw err;
    }

    await emitSubAgentExchange(parentChannel, parentThreadId, {
      direction:      'to_agent',
      agentId:        childAgent.graphAgentId,
      label:          title,
      summary:        `Opened ${ title } in a tab`,
      detail:         task.prompt,
      status:         'running',
      jobId:          job.jobId,
      taskIndex:      0,
      conversationId: childThreadId,
    });

    return {
      jobId: job.jobId, contractId: job.jobId, childThreadId, agentId: childAgent.graphAgentId, title, status: job.status,
      ...(placement.foreground ? { foreground: placement.foreground } : {}),
    };
  }

  /** Background children: one job for the batch, each child a full graph run. */
  private async launchHidden(tasks: SpawnTask[], input: any, parentDepth: number, decisions: TabVisibilityDecision[]): Promise<ToolResponse> {
    const metadata = (this.state as any)?.metadata ?? {};
    const request: HiddenTaskLaunchRequest<SpawnTask, any, TabVisibilityDecision> = {
      tasks,
      input,
      parent: {
        parentChannel: metadata.wsChannel || 'sulla-desktop',
        parentThreadId: metadata.threadId,
        parentAgentId: resolveAgentIdentity(metadata) || undefined,
        parentDepth,
      },
      decisions,
    };
    return HiddenTaskLauncher.launch(request, value => this.runHiddenTasks(value));
  }

  /** Starts a durable executor task through this Mac's ordinary hidden-runner path. */
  public async launchRemoteExecutorTask(input: {
    job: AgentJob;
    taskIndex: number;
    parentThreadId: string;
  }, request: HiddenTaskLaunchRequest<SpawnTask, Record<string, unknown>, TabVisibilityDecision>): Promise<void> {
    const job = await getJob(input.job.jobId);
    const task = job?.tasks[input.taskIndex];
    if (!job || job.parentChannel !== 'remote' || job.parentThreadId !== input.parentThreadId ||
      !task || task.status !== 'running' || !task.inputProducerId?.startsWith('remote-job-spawn:')) {
      throw new Error('The durable remote executor task is no longer admitted for launch.');
    }
    const parentDepth = Math.max(0, (Number(task.depth) || 1) - 1);
    this.setState({ metadata: { wsChannel: job.parentChannel, threadId: job.parentThreadId, routedAgentId: job.parentAgentId } });
    const hiddenRequest: HiddenTaskLaunchRequest<SpawnTask, Record<string, unknown>, TabVisibilityDecision> = {
      tasks: [task as SpawnTask],
      input: { ...request.input, remoteExecutorJobId: job.jobId },
      parent: {
        parentChannel: job.parentChannel,
        parentThreadId: job.parentThreadId,
        parentAgentId: job.parentAgentId,
        parentDepth,
      },
      decisions: [],
    };
    const response = await this.runHiddenTasks(hiddenRequest);
    if (!response.successBoolean) throw new Error(response.responseString || 'Remote hidden task launch was refused.');
  }

  private async runHiddenTasks(request: HiddenTaskLaunchRequest<SpawnTask, any, TabVisibilityDecision>): Promise<ToolResponse> {
    const { input, parent: parentContext, decisions } = request;
    const { parentChannel, parentThreadId, parentAgentId, parentDepth } = parentContext;
    const remoteExecutorJobId = typeof input.remoteExecutorJobId === 'string' ? input.remoteExecutorJobId : undefined;
    const remoteExecutorJob = remoteExecutorJobId ? await getJob(remoteExecutorJobId) : undefined;
    if (remoteExecutorJobId && (!remoteExecutorJob || remoteExecutorJob.parentChannel !== 'remote' ||
      remoteExecutorJob.parentThreadId !== parentThreadId || remoteExecutorJob.status !== 'running' ||
      remoteExecutorJob.tasks.length !== 1 || remoteExecutorJob.tasks[0]?.status !== 'running')) {
      throw new Error('The durable remote executor job is no longer eligible for hidden launch.');
    }
    const tasks = remoteExecutorJob ? remoteExecutorJob.tasks.map(task => task as SpawnTask) : request.tasks;
    // ── Options ───────────────────────────────────────────────────
    const parallel: boolean = input.parallel !== false; // default true
    const async_: boolean = input.async !== false;       // default true

    // ── Lazy imports (keep out of renderer bundle) ──────────────
    const { GraphRegistry } = await import('../../services/GraphRegistry');
    const { captureProviderCliSnapshot } = await import('../../../backend/providerCliUpdates');
    const providerCliSnapshot = await captureProviderCliSnapshot();

    const contracts: AgentContractSpec[] = tasks.map(task => normalizeContract(task.contract));
    const taskWorkspaceInfo = await Promise.all(tasks.map(async task => {
      const selector = taskAgentSelector(task);
      const definition = selector ? await agentDefinitionService.findBySlug(selector) : null;
      const location = effectiveAgentRunLocation(String(task.runLocation ?? definition?.run_location ?? DEFAULT_AGENT_RUN_LOCATION)) === 'vm'
        ? 'vm' as const
        : 'container' as const;
      const observedBranch = location === 'container' ? undefined : await this.workspaceInspector.branch(task.workspacePath);
      return { location, observedBranch };
    }));
    const jobTasks: AgentJobTask[] = tasks.map((task, index) => {
      const agentId = taskAgentSelector(task) || parentChannel;
      const workspaceFields = this.jobTaskWorkspaceFields(task);
      const branch = taskWorkspaceInfo[index].observedBranch ?? workspaceFields.workspaceBranch;
      return {
        agentId,
        label:      task.label || agentId || `task-${ index }`,
        prompt:           task.prompt,
        workerModelRoute: this.workerRoutes.get(task),
        modelDecision: this.modelDecisions.get(task),
        modelOverride: this.modelOverrides.get(task),
        workflowStep:     task.workflowStep,
        providerCliSnapshot,
        provider:         task.provider?.trim() || undefined,
        model:      task.model?.trim() || undefined,
        ...(task.effort !== undefined ? { effort: task.effort } : {}),
        runLocation: taskWorkspaceInfo[index].location,
        ...(task.sandboxed !== undefined ? { sandboxed: task.sandboxed } : {}),
        ...workspaceFields,
        workspacePath: task.workspacePath,
        ...(branch ? { branch } : {}),
        taskId:           task.projectTaskId?.trim(),
        followUpOf:       task.followUpOf,
        inlineReviewDigest: this.inlineReviewDigests.get(task),
        inlineAcceptanceSource: this.inlineAcceptanceSources.get(task),
        status: 'queued', spawnMode: async_ ? 'async' : 'sync',
        visibility: 'hidden',
        ...(decisions[index]?.requestedVisibility ? { requestedVisibility: decisions[index].requestedVisibility, downgradeReason: decisions[index].downgradeReason } : {}),
        contract:   contracts[index],
        depth:      parentDepth + 1,
      };
    });
    const jobOptions = {
      visibility:  'hidden' as const,
      parentAgentId,
      // Dedupe is intentionally per single-task call; multi-task batches are
      // never partially reused. An omitted label opts out completely.
      dedupeLabel: tasks.length === 1 ? tasks[0].label?.trim() : undefined,
    };

    // Abort signal for THIS job (set once the job is created below).
    // Threaded into each sub-agent so stop_agent_job(jobId) can cancel them.
    const taskAbortSignals: AbortSignal[] = [];
    // Set once a job exists; its id is the dead-run activity key for the job.
    let activityJobId: string | undefined;
    // Delegation-log row per task index, so delivery can be recorded later.
    const delegationIds: (string | null)[] = [];

    // ── Single task executor ────────────────────────────────────
    const executePersistedTask = async(input: { task: AgentJobTask; taskIndex: number; threadId: string; generation: number; turnTiming?: TurnTiming }): Promise<AgentJobResult> => {
      const task: SpawnTask = { ...input.task, agentId: input.task.agentId, projectTaskId: input.task.taskId };
      const index = input.taskIndex;
      const threadId = input.threadId;
      const selector = taskAgentSelector(task);
      const label = task.label || selector || `task-${ index }`;
      const agentConfigChannel = taskGraphAgentChannel(task, parentChannel);
      const contract = contracts[index];
      const taskAbortSignal = taskAbortSignals[index];
      const delegationId = await safeStartDelegation(this.delegationFor(task, { childThreadId: threadId, refId: activityJobId ?? null }));
      delegationIds[index] = delegationId;

      let releaseContainerBoot: (() => void) | undefined;
      const beginContainerBoot = () => {
        releaseContainerBoot ??= ActiveContainerRecoveryRegistry.shared.begin(threadId);
      };
      const endContainerBoot = () => {
        releaseContainerBoot?.();
        releaseContainerBoot = undefined;
      };

      if (activityJobId) {
        const generation = input.generation ?? 1;
        task.inputProducerId = input.task.inputProducerId && (input.task.generation ?? 1) === generation
          ? input.task.inputProducerId
          : `agent-task:${ activityJobId }:${ index }:${ generation }`;
        beginContainerBoot();
        try {
          await updateJobTask(activityJobId, index, { status: 'running', threadId, startedAt: Date.now(), inputProducerId: task.inputProducerId });
          await emitSubAgentExchange(parentChannel, parentThreadId, {
            direction: 'to_agent',
            agentId: selector || parentChannel,
            label,
            summary: `Started ${ label }`,
            detail: task.prompt,
            status: 'running',
            jobId: activityJobId,
            taskIndex: index,
            conversationId: threadId,
          });
        } catch (err) {
          endContainerBoot();
          throw err;
        }
      }

      let subStateRef: any;
      let containerLifecycle: DelegatedContainerLifecycleSession | undefined;
      let runLocation: 'vm' | 'container' = 'container';
      let taskResult: AgentJobResult | undefined;
      const returnedTask = async() => {
        if (!activityJobId) return undefined;
        const settled = (await getJob(activityJobId))?.tasks[index];
        return settled?.returnedAt ? settled : undefined;
      };
      const cancelScheduledWait = () => {
        if (activityJobId) void agentWaitProvider.cancel(activityJobId, index).catch(() => {});
      };
      // Set only once this runner registered with sleep prevention, so a runner that throws
      // earlier never decrements another live runner's count in the finally below.
      let runnerRegistered = false;
      // This runner is the only turn owner for its thread from before its
      // first turn until its loop has fully ended, across every park and the
      // container stop/start around it. Wake producers that see the claim
      // inject + wake() instead of dispatching a second (dormant) turn.
      agentJobLifecycle.claimRunner(threadId);
      let runnerClaimed = true;
      const releaseRunnerClaim = () => {
        if (!runnerClaimed) return;
        runnerClaimed = false;
        agentJobLifecycle.releaseRunner(threadId);
      };
      try {
        const { graph, state: subState } = await GraphRegistry.getOrCreateAgentGraph(
          agentConfigChannel,
          threadId,
        ) as { graph: any; state: any };
        subStateRef = subState;
        const inheritedHeartbeatLineage = this.heartbeatLineage.inheritedMarker((this.state as any)?.metadata);
        if (inheritedHeartbeatLineage) subState.metadata.heartbeatLineage = inheritedHeartbeatLineage;
        else delete subState.metadata.heartbeatLineage;
        if (input.turnTiming) {
          subState.metadata.runId = input.turnTiming.runId;
          Object.defineProperty(subState, '__turnTiming', { value: input.turnTiming, configurable: true, enumerable: false });
        }
        installWorkerRoute(subState, input.task.workerModelRoute, activityJobId ? { jobId: activityJobId, taskIndex: index, generation: input.generation } : undefined);
        subState.metadata.modelDecision = input.task.modelDecision;
        if (input.task.modelOverride) subState.metadata.modelOverride = input.task.modelOverride;
        else delete subState.metadata.modelOverride;
        if (activityJobId) subState.metadata.modelDecisionTask = { jobId: activityJobId, taskIndex: index, generation: input.generation ?? 1, threadId };
        else delete subState.metadata.modelDecisionTask;
        if (input.task.providerCliSnapshot) subState.metadata.providerCliSnapshot = input.task.providerCliSnapshot;
        // Cached/saved thread metadata may predate a run-location migration.
        // The current agent row is canonical; an explicit task override below
        // remains the only way for a caller to change one run.
        const currentDefinition = selector ? await agentDefinitionService.findBySlug(selector) : null;
        subState.metadata.agent = {
          ...(subState.metadata.agent ?? {}),
          ...(currentDefinition ? { runLocation: currentDefinition.run_location } : {}),
          ...(task.model ? { model: task.model.trim() } : {}),
          ...(task.provider ? { provider: task.provider.trim() } : {}),
          ...(task.effort !== undefined ? { effort: task.effort } : {}),
          ...(task.runLocation ? { runLocation: task.runLocation } : {}),
        };
        if (input.turnTiming) {
          const route = input.task.workerModelRoute;
          const selectedRoute = route?.candidates?.[route.selected];
          const timingRoute = new TurnTimingRouteLabel(cliPinnedModelId).route(
            task.provider || selectedRoute?.provider || subState.metadata.agent?.provider,
            task.model || selectedRoute?.model || subState.metadata.agent?.model || null,
          );
          input.turnTiming.setProviderModel(timingRoute.provider, timingRoute.model);
        }
        if (!input.task.workerModelRoute && (task.model || task.provider)) {
          const { resolveLaunchModelPrecedence } = await import('../../languagemodels/modelPrecedence');
          const { modelRouter } = await import('../../languagemodels/modelRouter');
          const precedence = resolveLaunchModelPrecedence({ override: { provider: task.provider, model: task.model, effort: task.effort } });
          const requested = precedence.requested!;
          await modelRouter.resolve('agents', precedence.choice).catch(error => {
            throw new ModelOverrideRefusal(requested, error);
          });
        }

        // Inject the brief and its return contract.
        DeferredStallInput.appendActionable(subState, {
          role:    'user',
          content: activityJobId
            ? `${ task.prompt }\n\n${ contractFooter({ jobId: activityJobId, contract, visibility: 'hidden' }) }`
            : task.prompt,
          ...(task.inputProducerId ? { metadata: { inputProducerId: task.inputProducerId } } : {}),
        });

        // Mark as sub-agent. Spawned agents do real delegated work — primary
        // model chain, not the subconscious observer slot.
        subState.metadata.isSubAgent = true;
        subState.metadata.runtimeRunnerActive = true;
        // Only a runner actually driving the graph keeps the Mac awake (not the durable row).
        if (activityJobId) {
          agentJobProvider.workSleepPrevention.taskRunnerStarted(activityJobId, index);
          runnerRegistered = true;
        }
        subState.metadata.modelSlot = 'primary';
        subState.metadata.subAgentDepth = parentDepth + 1;
        subState.metadata.workflowParentChannel = parentChannel;
        subState.metadata.productOwnerWorkflowStep = task.workflowStep;
        subState.metadata.delegatedJobId = activityJobId;
        subState.metadata.delegatedTaskIndex = index;
        // Any later turn on this hidden thread (dispatched, dormant or after a
        // restart) must use the runner's workspace key, so the launch gate
        // serializes it with the runner and it finds the same workspace (G4).
        if (activityJobId) {
          const { delegatedThreadPersistenceKey } = await import('../../services/DelegatedContainerKey');
          subState.metadata.containerPersistenceKey = delegatedThreadPersistenceKey(threadId);
        }
        subState.metadata.delegatedGeneration = input.generation ?? 1;
        subState.metadata.managerAgentId = parentAgentId || parentChannel;
        subState.metadata.managerThreadId = parentThreadId;
        await new SpawnAgentBrowserIdentity().apply(
          ((this.state as any)?.metadata ?? {}) as Record<string, unknown>, subState.metadata,
          { parentThreadId, executionThreadId: threadId, jobId: activityJobId, taskIndex: index }, findTaskByThread,
        );
        // While this runner drives the graph, a human typing into the thread
        // (after "Open in tab") steers it instead of starting a second run.
        subState.metadata.delegatedRunActive = true;
        // Activity flows up: anything this sub-agent does keeps its parent run
        // (and this job) alive for dead-run detection.
        const activityKeys = RunActivity.inherit(
          (this.state as any)?.metadata, ...(activityJobId ? [activityJobId, `${ activityJobId }#${ index }`] : []),
        );
        subState.metadata.activityKeys = activityKeys;
        if (activityJobId) RunActivity.diagnostics.spawnTaskKey(`${ activityJobId }#${ index }`);
        // Propagate abort so both the user's stop button (parent AbortService)
        // AND stop_agent_job(jobId) (this job's signal) reach the sub-agents.
        // options.abort is typed AbortService everywhere else (Graph / BaseNode /
        // throwIfAborted). The 2026-07-15 wiring treated it as AbortSignal and
        // called AbortSignal.any([AbortService, jobSignal]) — TypeError:
        // "signals[0] must be AbortSignal". Keep the contract: always write
        // an AbortService that fans out from whichever sources exist.
        const parentAbort = (this.state as any)?.metadata?.options?.abort;
        // Fire-and-forget children outlive a superseded parent turn. Their
        // durable job abort is fired by stop_agent_job and by an explicit
        // stop_run on the parent thread. Synchronous children remain coupled.
        const combined = childAbortForJob(async_, parentAbort, taskAbortSignal);
        taskAbortSignal?.addEventListener('abort', cancelScheduledWait, { once: true });

        if (combined) {
          subState.metadata.options ??= {};
          subState.metadata.options.abort = combined;
        }

        // Register this threadId on the parent so user-abort fans out to it
        const parentMeta = (this.state as any)?.metadata;
        if (parentMeta) {
          const active = (parentMeta.activeSubAgentThreadIds ??= []);
          if (!active.includes(threadId)) active.push(threadId);
        }

        runLocation = effectiveAgentRunLocation(String(subState.metadata.agent?.runLocation ?? DEFAULT_AGENT_RUN_LOCATION)) === 'vm'
          ? 'vm'
          : 'container';
        if (runLocation === 'container') {
          const { modelRouter } = await import('../../languagemodels/modelRouter');
          const { effectiveModelChoice } = await import('../../languagemodels/threadModelChoice');
          const choice = input.task.workerModelRoute ? undefined : effectiveModelChoice({ provider: subState.metadata.agent?.provider, model: subState.metadata.agent?.model, effort: subState.metadata.agent?.effort, metadata: subState.metadata, agentChoice: currentDefinition?.model_choice });
          const routed = (input.task.workerModelRoute ? await workerModelRouting.resolveRoute(subState.metadata.workerModelRoute, combined?.signal ?? taskAbortSignal) : await modelRouter.resolve('agents', choice))[0];
          const provider = String(routed?.provider || subState.metadata.agent?.provider || '').trim();
          if (!activityJobId) throw new Error('Container agents require a durable job identity');
          const promptMessage = subState.messages[subState.messages.length - 1];
          if (typeof promptMessage?.content === 'string') {
            promptMessage.content += `\n\n${ SpawnAgentWorker.CONTAINER_WORKSPACE_NOTE }`;
          }
          const { createAgentContainerLifecycle } = await import('../../services/AgentContainerLauncher');
          const { delegatedThreadPersistenceKey } = await import('../../services/DelegatedContainerKey');
          // Decided once per TASK, from the job record (not the rebuilt SpawnTask: its `branch` is the
          // observed workspacePath branch), and stored on it: a park/wake, a dormant or tab wake and a
          // restart recovery all keep the same workspace, branch and mode (TaskWorkspacePin).
          const workspaceTarget = { jobId: activityJobId, taskIndex: index };
          const workspaceDecision = await this.workspacePin.decision(workspaceTarget, input.task, {
            kind:        'delegated',
            agentSlug:   selector,
            sandboxed:   input.task.sandboxed ?? task.sandboxed,
            repo:        input.task.workspaceRepo,
            branch:      input.task.workspaceBranch,
            workspace:   input.task.workspaceNeed,
            runLocation: subState.metadata.agent?.runLocation,
          });
          // Set from the stored first-lifecycle mode (restart recovery) or after this run's first lifecycle.
          // input.task is the record before this run marked it running: an unpinned task whose record
          // already shows lifecycle history stays sandboxed (LegacyTaskWorkspaceMode.hasHistory), unless
          // its own session still holds its shared writer lease (only its `shared` pin write failed).
          let storedWorkspaceMode: PinnedWorkspaceMode | undefined = this.workspacePin.pinned(input.task);
          const sharedLeaseHeld = !storedWorkspaceMode && this.legacyWorkspaceMode.hasHistory({ task: input.task })
            && await this.sharedHolderEvidence.holdsLease(workspaceDecision, workspaceTarget);
          let pinnedWorkspaceMode: PinnedWorkspaceMode | undefined = this.legacyWorkspaceMode.resolve(storedWorkspaceMode, { task: input.task, sharedLeaseHeld });
          let lifecycleCreated = false;
          const createLifecycle = async() => {
            const recoverExistingWorkspace = lifecycleCreated;
            lifecycleCreated = true;
            const lifecycleRun: AgentContainerLifecycleRun = {
              kind: 'delegated',
              jobId: activityJobId!,
              taskIndex: index,
              provider,
              model:          routed?.model || subState.metadata.agent?.model,
              providerCliSnapshot: input.task.providerCliSnapshot,
              workspacePath:  task.workspacePath,
              state: subState,
              signal: combined?.signal ?? taskAbortSignal,
              // A scheduled wait may exceed the container idle limit. Resume
              // the exact retained container when it still exists; the first
              // launch of each task starts fresh. A container removed while
              // idle is never restored: the wake starts fresh and recovers
              // only from Files or the pushed Git branch.
              recoverExistingWorkspace,
              // This runner owns the task: a matching container still running
              // on resume is a stray duplicate, evicted rather than fatal.
              evictDuplicateOnResume: recoverExistingWorkspace,
              persistenceKey: delegatedThreadPersistenceKey(threadId),
              workspace: workspaceDecision,
              ...(pinnedWorkspaceMode ? { pinnedWorkspaceMode } : {}),
            };
            const lifecycle = await createAgentContainerLifecycle(lifecycleRun);
            pinnedWorkspaceMode = storedWorkspaceMode = await this.workspacePin.pin(workspaceTarget, { workspaceMode: storedWorkspaceMode }, lifecycle.workspaceMode);
            const attachedBranch = lifecycle.sharedWorkspace?.branch ?? input.task.branch ?? input.task.workspaceBranch;
            await updateJobTask(activityJobId!, index, {
              runLocation: 'container',
              ...(attachedBranch ? { branch: attachedBranch } : {}),
              ...(lifecycle.sharedWorkspace?.repo ? { workspaceRepo: lifecycle.sharedWorkspace.repo } : {}),
              ...(lifecycle.sharedWorkspace?.branch ? { workspaceBranch: lifecycle.sharedWorkspace.branch } : {}),
            });
            // The worktree is only known after attach: the note states this lifecycle's actual workspace.
            if (typeof promptMessage?.content === 'string') promptMessage.content = this.workspaceNote.apply(promptMessage.content, lifecycle);
            return lifecycle;
          };
          containerLifecycle = await DelegatedContainerLifecycleSession.start(
            createLifecycle,
            {
              jobId: activityJobId!,
              taskIndex: index,
              threadId,
              providerCliSnapshot: input.task.providerCliSnapshot,
            },
          );
        }
        // Container (if any) is now live and registered; release the first-launch boot hold.
        endContainerBoot();

        const quotaWaitPolicy = new QuotaWaitParkingPolicy();
        // Execute and settle every delegated turn through one policy loop.
        // The loop is intentionally re-entered after every wake/reminder so a
        // worker can schedule any number of waits on the same thread.
        const executeGraph = async() => {
          const runSignal = combined?.signal ?? taskAbortSignal;
          if (agentExecutionReadiness.active) await agentExecutionReadiness.wait(runSignal);
          const quotaWait = (subState.metadata as any).quotaWait
            ? await quotaWaitPolicy.checkRecordedWait(subState)
            : undefined;
          if (quotaWait) {
            await this.appendQuotaWaitNotice(subState, quotaWaitPolicy, quotaWait, Boolean((subState.metadata as any).quotaWaitNotice));
            return subState;
          }
          silentTurns.beginTurn();
          // VM jobs must not inherit the spawner's container scope; container jobs enter their own
          // wrapped in container lifecycle recovery so a lost container/lifecycle mints a fresh run.
          const result = containerLifecycle
            ? await containerLifecycle.execute(() => graph.execute(subState), runSignal)
            : await new DelegatedTurnScope().run(() => graph.execute(subState));
          if (activityJobId) await updateJobTask(activityJobId, index, await this.operationalSnapshot(task.workspacePath, result, runLocation === 'container'));
          if ((agentExecutionReadiness.draining || subState.metadata.runtimeInterrupted) && !await returnedTask()) throw Object.assign(executionAbort(), { runtimeInterrupted: true });
          return result;
        };
        const failedManagerCompletionRerouter = new FailedManagerCompletionRerouter();
        const descendantCounter = new DelegatedDescendantCounter(() => agentJobProvider.states.refreshLive());
        const ownInboxChannel = String(subState.metadata.wsChannel || agentConfigChannel);
        const pendingInput = new DelegatedPendingInputProbe(subState, { port: { hasQueued: hasQueuedAgentCompletions }, channel: ownInboxChannel, threadId });
        const hasUnreadInput = () => pendingInput.hasUnreadInput();
        const stalledWorkBlockers = new StalledWorkBlockerReporter();
        // "[SILENT]"-only turns: one reminder, then a timer-less park until a
        // genuinely new event. Counters are durable on the task record. The
        // park alerts the manager once and settles blocked after 45 min.
        const silentTurns = new DelegatedSilentTurnTracker(subState, {
          getTask:            async() => activityJobId ? (await getJob(activityJobId))?.tasks[index] : undefined,
          updateTask:         async(patch) => { if (activityJobId) await updateJobTask(activityJobId, index, patch) },
          parkTask:           async() => { if (activityJobId) await agentJobLifecycle.endWakeTurn(activityJobId, index) },
          parkAndWaitForWake: (stillActionable, deadline) => agentJobLifecycle.parkAndWaitForWake(threadId, async() => { await containerLifecycle?.park() }, this.withDeadline(combined?.signal ?? taskAbortSignal, deadline), stillActionable),
          waitForWake:        (stillActionable, deadline) => agentJobLifecycle.waitForWake(threadId, this.withDeadline(combined?.signal ?? taskAbortSignal, deadline), stillActionable),
          target:             () => activityJobId ? { jobId: activityJobId, taskIndex: index, threadId } : undefined,
          aborted:            () => Boolean((combined?.signal ?? taskAbortSignal)?.aborted),
          returned:           async() => Boolean(await returnedTask()),
          unreadInputs:       () => [...pendingSteers(subState), ...DeferredStallInput.actionableMessages(subState)],
          queuedCompletions:  () => hasQueuedAgentCompletions(ownInboxChannel, threadId),
          settleStaleInput:   (messages) => {
            for (const message of messages) if (isPendingSteer(message)) markSteerDelivered(message);
            DeferredStallInput.settledInputs(subState, messages);
          },
        }, undefined, undefined, new NoProgressParkNotifier(stalledWorkBlockers, NoProgressParkDeadline.DEFAULT_MS / 60_000, Date.now, message => Logging.background.warn(message)));
        const ownInbox = new ManagerCompletionInboxReturn(
          { take: takeAgentCompletions, requeueQuietly: requeueAgentCompletionQuietly },
          ownInboxChannel, threadId);
        const resumeRecovery = new ResumeLaunchRecovery({
          park:        (jobId, taskIndex, request) => agentWaitProvider.parking.park(jobId, taskIndex, request),
          pendingWait: (jobId, taskIndex) => agentWaitProvider.repository.pending(jobId, taskIndex),
          restoreWait: wait => agentWaitProvider.parking.restore({ ...wait, state: 'scheduled' }),
          waitForWake: (wakeThreadId, signal) => agentJobLifecycle.waitForWake(wakeThreadId, signal, hasUnreadInput),
          // The runner loop's own post-wake checks: shutdown/sleep hands the task
          // to restart recovery, a returned task stops the loop.
          afterWake:   async() => {
            if ((agentExecutionReadiness.draining || subState.metadata.runtimeInterrupted) && !await returnedTask()) throw Object.assign(executionAbort(), { runtimeInterrupted: true });
            return !(combined?.signal ?? taskAbortSignal)?.aborted && !await returnedTask();
          },
          resume:      (jobId, taskIndex) => agentJobLifecycle.resume(jobId, taskIndex),
          cancelWait:  (jobId, taskIndex, waitId) => agentWaitProvider.cancel(jobId, taskIndex, waitId),
          openWork:    workThreadId => descendantCounter.openDescendantsForThread(workThreadId),
          raiseBlocker: (blockedThreadId, summary, blocker) => stalledWorkBlockers.raise(blockedThreadId, summary, blocker),
          warn:        message => Logging.background.warn(message),
        });
        const resumeTarget = { jobId: activityJobId!, taskIndex: index, threadId, signal: combined?.signal ?? taskAbortSignal };
        // Every turn start consumes wakes latched before it (G6).
        const beginRunnerTurn = () => {
          subState.metadata.delegatedRunActive = true;
          agentJobLifecycle.beginRunnerTurn(threadId);
        };
        const freshTurnRunner = new DelegatedFreshTurnRunner({
          jobId:                  activityJobId,
          taskIndex:              index,
          threadId,
          state:                  subState,
          signal:                 taskAbortSignal,
          prepare:                state => this.turnPreparer.prepare(state),
          execute:                executeGraph,
          returnedTask,
          getJob,
          openChildren:           childThreadId => agentJobLifecycle.openChildren(childThreadId),
          pendingWait:            (jobId, taskIndex) => agentWaitProvider.repository.pending(jobId, taskIndex),
          updateJobTask,
          endWakeTurn:            (jobId, taskIndex) => agentJobLifecycle.endWakeTurn(jobId, taskIndex),
          waitForWake:            (wakeThreadId, signal) => agentJobLifecycle.waitForWake(wakeThreadId, signal, hasUnreadInput),
          resume:                 async(jobId, taskIndex) => {
            await ActiveContainerRecoveryRegistry.shared.track(threadId, async() => {
              await agentJobLifecycle.resume(jobId, taskIndex);
              await containerLifecycle?.resume(combined?.signal ?? taskAbortSignal);
            });
          },
          rerouteCompletions:     (manager, taskIndex, reason, entries) => failedManagerCompletionRerouter.route(manager, taskIndex, reason, entries),
          // Durable delivery mark AND the inbox claim ack (acknowledgedKeys), so a
          // consumed result is never replayed to this manager.
          acknowledgeCompletions: entries => Promise.all(entries.map(entry =>
            agentJobProvider.completionAcknowledgements.acknowledge(entry))),
          openDescendants:        descendantThreadId => descendantCounter.openDescendantsForThread(descendantThreadId),
          scheduleRetryWake:      (jobId, taskIndex, seconds, reason) => agentWaitProvider.parking.park(jobId, taskIndex, AgentWaitRequest.create(seconds, reason)),
          cancelRetryWake:        (jobId, taskIndex, waitId) => agentWaitProvider.cancel(jobId, taskIndex, waitId),
          raiseBlocker:           (blockedThreadId, summary, blocker) => stalledWorkBlockers.raise(blockedThreadId, summary, blocker),
          warn:                   message => Logging.background.warn(message),
          returnCompletions:      entries => ownInbox.giveBack(entries),
          reclaimCompletions:     entries => ownInbox.reclaim(entries),
        });
        const runFreshTurn = (currentState: any) => freshTurnRunner.run(currentState);

        let finalState = await executeGraph();
        let returned = await returnedTask();
        // Durable on the task record: a restart or dormant wake never re-arms them.
        let { reminderSent, autoParkCount } = await silentTurns.counters();
        const settlementPolicy = new DelegatedTurnSettlementPolicy();
        let noProgressTimeoutSummary: string | undefined;
        while (activityJobId && taskAbortSignal?.aborted !== true) {
          const openChildren = await agentJobLifecycle.openChildren(threadId);
          const pendingWait = await agentWaitProvider.repository.pending(activityJobId, index);
          // A timer/message can claim the durable wait before this turn reaches
          // settlement. The task's parked state remains authoritative during
          // that race, so consume the queued wake instead of fabricating a
          // missing-contract failure.
          const taskStillParked = (await getJob(activityJobId))?.tasks[index]?.status === 'parked';
          const turnOutcome = extractAgentTurnOutcome(finalState, task.prompt);
          const hadQuotaWait = Boolean((subState.metadata as any).quotaWait);
          const quotaWait = hadQuotaWait ? await quotaWaitPolicy.checkRecordedWait(subState) : undefined;
          if (!returned && hadQuotaWait && !quotaWait) {
            // A reset may pass between the refusal and settlement. Clear the
            // stale blocker and make one ordinary run instead of completing a
            // task as blocked.
            const turn = await runFreshTurn(finalState);
            finalState = turn.finalState;
            returned = turn.returned;
            continue;
          }
          const silentTurn = await silentTurns.settleTurn();
          ({ reminderSent, autoParkCount } = silentTurn);
          const settlement = settlementPolicy.decide({
            returned: Boolean(returned), openChildren, pendingWait: Boolean(pendingWait) || taskStillParked, reminderSent,
            quotaWait: Boolean(quotaWait), autoParkCount, finalText: turnOutcome.text, schemaContract: Boolean(contract.schema),
            silentOnly: silentTurn.silentOnly, silentTurnCount: silentTurn.silentTurnCount,
          });
          if (settlement === 'terminal' || settlement === 'fail') break;

          if (settlement === 'quota_park' && quotaWait) {
            await agentWaitProvider.parking.park(activityJobId, index, quotaWaitPolicy.waitRequest(quotaWait));
            endContainerBoot();
            subState.metadata.delegatedRunActive = false;
            // Waiter first, then stop the container: a wake during the stop is
            // latched/released here instead of starting a second copy.
            await agentJobLifecycle.parkAndWaitForWake(threadId, async() => { await containerLifecycle?.park() }, combined?.signal ?? taskAbortSignal, hasUnreadInput);
            if ((agentExecutionReadiness.draining || subState.metadata.runtimeInterrupted) && !await returnedTask()) throw Object.assign(executionAbort(), { runtimeInterrupted: true });
            if (taskAbortSignal?.aborted) break;
            returned = await returnedTask();
            if (returned) continue;
            beginContainerBoot();
            await agentJobLifecycle.resume(activityJobId, index);
            await agentWaitProvider.cancel(activityJobId, index);
            const stillBlocked = await quotaWaitPolicy.checkRecordedWait(subState);
            if (stillBlocked) {
              // This wake may carry a message for the parked task. Persist the
              // explanation now because the next loop iteration re-parks
              // directly and never calls executeGraph. Keep the boot hold until
              // the next iteration's park() flips status back to 'parked'.
              await this.appendQuotaWaitNotice(subState, quotaWaitPolicy, stillBlocked, true);
              continue;
            }
            const resumedQuota = await resumeRecovery.run(resumeTarget, async() => { await containerLifecycle?.resume(combined?.signal ?? taskAbortSignal) });
            endContainerBoot();
            if (!resumedQuota) { returned = await returnedTask(); break; }
            beginRunnerTurn();
            const turn = await runFreshTurn(finalState);
            finalState = turn.finalState;
            returned = turn.returned;
            continue;
          }

          if (settlement === 'remind') {
            DeferredStallInput.appendActionable(subState, { role: 'user', content: CONTRACT_REMINDER, metadata: { source: 'contract_reminder' } });
            reminderSent = true;
            await silentTurns.recordReminder();
            const turn = await runFreshTurn(finalState);
            finalState = turn.finalState;
            returned = turn.returned;
            continue;
          }

          if (settlement === 'auto_park') {
            autoParkCount += 1;
            await silentTurns.recordAutoPark(autoParkCount);
            const reason = 'ended turn without returning; auto-parked';
            await agentWaitProvider.parking.park(activityJobId, index, AgentWaitRequest.create(300, reason));
            subState.metadata.delegatedRunActive = false;
            // Waiter first, then stop the container: a wake during the stop is
            // latched/released here instead of starting a second copy.
            await agentJobLifecycle.parkAndWaitForWake(threadId, async() => { await containerLifecycle?.park() }, combined?.signal ?? taskAbortSignal, hasUnreadInput);
            if ((agentExecutionReadiness.draining || subState.metadata.runtimeInterrupted) && !await returnedTask()) throw Object.assign(executionAbort(), { runtimeInterrupted: true });
            if (taskAbortSignal?.aborted) break;
            beginContainerBoot();
            await agentJobLifecycle.resume(activityJobId, index);
            await agentWaitProvider.cancel(activityJobId, index);
            if (settlementPolicy.decide({ returned: false, openChildren: 0, pendingWait: false, reminderSent: true, autoParkCount, finalText: turnOutcome.text, schemaContract: Boolean(contract.schema) }) === 'fail') {
              endContainerBoot();
              finalState = { ...finalState, messages: [...(finalState.messages ?? []), { role: 'assistant', content: 'ended turn 3 times without returning' }] };
              break;
            }
            const resumedAuto = await resumeRecovery.run(resumeTarget, async() => { await containerLifecycle?.resume(combined?.signal ?? taskAbortSignal) });
            endContainerBoot();
            if (!resumedAuto) { returned = await returnedTask(); break; }
            beginRunnerTurn();
            DeferredStallInput.appendActionable(subState, { role: 'user', content: 'You ended your turn without return_result. Continue your task; call return_result when done or agents/wait with a finite positive seconds value and a concise plain-English reason explaining what you are waiting on.', metadata: { source: 'auto_park_resume' } });
            const turn = await runFreshTurn(finalState);
            finalState = turn.finalState;
            returned = turn.returned;
            continue;
          }

          if (settlement === 'silent_park') {
            // Second "[SILENT]"-only turn: park with NO timer (no_progress_park).
            // A wake that only re-offers consumed input is retired without a
            // model call; only a genuinely new event runs the next turn.
            subState.metadata.delegatedRunActive = false;
            const parkOutcome = await silentTurns.parkUntilFreshInput();
            if ((agentExecutionReadiness.draining || subState.metadata.runtimeInterrupted) && !await returnedTask()) throw Object.assign(executionAbort(), { runtimeInterrupted: true });
            if (taskAbortSignal?.aborted) break;
            returned = await returnedTask();
            if (returned) continue;
            if (parkOutcome === 'timed_out') {
              // Safety net: nothing new for 45 min. Settle blocked (no model
              // call) so the manager always receives a result.
              noProgressTimeoutSummary = silentTurns.timeoutSummary();
              break;
            }
            beginContainerBoot();
            await agentJobLifecycle.resume(activityJobId, index);
            const resumedSilent = await resumeRecovery.run(resumeTarget, async() => { await containerLifecycle?.resume(combined?.signal ?? taskAbortSignal) });
            endContainerBoot();
            if (!resumedSilent) { returned = await returnedTask(); break; }
            beginRunnerTurn();
            const turn = await runFreshTurn(finalState);
            finalState = turn.finalState;
            returned = turn.returned;
            continue;
          }

          // Preserve F-1 exactly: child parking remains owned by
          // parkWhenWaiting(), including its own fresh open-child check.
          if (settlement === 'child_park' && !await agentJobLifecycle.parkWhenWaiting(activityJobId, index, threadId)) continue;
          subState.metadata.delegatedRunActive = false;
          // Child and decision/timer parks both stop the container (C2): deps reclaimed, removed after 24 h idle.
          // The waiter is registered before the stop so a wake during it is never routed as dormant.
          await agentJobLifecycle.parkAndWaitForWake(threadId, async() => { await containerLifecycle?.parkFor(settlement) }, combined?.signal ?? taskAbortSignal, hasUnreadInput);
          if ((agentExecutionReadiness.draining || subState.metadata.runtimeInterrupted) && !await returnedTask()) throw Object.assign(executionAbort(), { runtimeInterrupted: true });
          if (taskAbortSignal?.aborted) break;
          returned = await returnedTask();
          if (returned) continue;
          beginContainerBoot();
          await agentJobLifecycle.resume(activityJobId, index);
          // A retryable launch refusal (duplicate still stopping, vault locked,
          // tools starting) re-parks and retries; it never fails a manager
          // that still has live children (G1).
          const resumedParked = await resumeRecovery.run(resumeTarget, async() => { await containerLifecycle?.resumeFor(settlement, combined?.signal ?? taskAbortSignal) });
          endContainerBoot();
          if (!resumedParked) { returned = await returnedTask(); break; }
          beginRunnerTurn();
          const turn = await runFreshTurn(finalState);
          finalState = turn.finalState;
          returned = turn.returned;
        }

        // Settlement and stop both invalidate any scheduled timer before
        // the task status changes, so a racing callback cannot wake it later.
        await agentWaitProvider.cancel(activityJobId!, index);
        taskAbortSignal?.removeEventListener('abort', cancelScheduledWait);

        const stoppedResult = activityJobId
          ? await stoppedTaskResult(activityJobId, index, label, threadId)
          : undefined;
        if (stoppedResult) {
          taskResult = stoppedResult;
        } else if (returned) {
          taskResult = returnedJobResult(returned, label, threadId);
        } else if (noProgressTimeoutSummary) {
          taskResult = { label, status: 'blocked', output: noProgressTimeoutSummary, threadId, contract: contract.name };
        } else {
          // Canonical blocked-branch + output-fallback chain for spawned jobs.
          const { status, text } = extractAgentTurnOutcome(finalState, task.prompt);
          taskResult = (settlementPolicy.decide({ returned: false, openChildren: 0, pendingWait: false, reminderSent, autoParkCount, finalText: text, schemaContract: Boolean(contract.schema) }) === 'fail') && status !== 'blocked'
            ? { label, status: 'error', output: `failed: ${ new MissingContractAfterReminderError(settlementPolicy.failureCause(finalState)).message }`, threadId, contract: contract.name }
            : { label, status, output: text, threadId, contract: contract.name };
        }

        await safeFinishDelegation(delegationId, {
          outcome: taskResult.status === 'completed' ? 'completed' : 'failed',
          detail:  taskResult.status === 'completed' ? '' : `${ taskResult.status }: ${ taskResult.output }`,
        });
        if (activityJobId) {
          await updateJobTask(activityJobId, index, {
            status: taskResult.status, threadId, finishedAt: Date.now(), ...await this.operationalSnapshot(task.workspacePath, finalState, runLocation === 'container'),
          });
          await emitSubAgentExchange(parentChannel, parentThreadId, {
            direction: 'from_agent',
            agentId: selector || parentChannel,
            label,
            summary: taskResult.status === 'completed' ? `${ label } finished` : `${ label } is ${ taskResult.status }`,
            detail: taskResult.output,
            status: taskResult.status === 'completed' ? 'done' : taskResult.status === 'stopped' ? 'stopped' : 'failed',
            jobId: activityJobId,
            taskIndex: index,
            conversationId: threadId,
          });
        }
        return taskResult;
      } catch (err) {
        // return_result is the completion commit point. A graph/provider error
        // racing after it must not overwrite the valid contract with failure.
        const returned = await returnedTask();

        if (returned) {
          taskResult = returnedJobResult(returned, label, threadId);
          await safeFinishDelegation(delegationId, { outcome: 'completed', detail: '' });
          if (activityJobId) {
            await updateJobTask(activityJobId, index, {
              status: taskResult.status, threadId, finishedAt: Date.now(),
              ...(subStateRef ? await this.operationalSnapshot(task.workspacePath, subStateRef, runLocation === 'container') : {}),
            });
          }
          return taskResult;
        }
        if (agentExecutionReadiness.draining || subStateRef?.metadata?.runtimeInterrupted) {
          // Leave the durable running/parked state for the existing recovery path.
          // Shutdown is not a failed task or a new completion.
          if (subStateRef) await saveThreadState(subStateRef);
          throw Object.assign(executionAbort(), { runtimeInterrupted: true });
        }
        const stoppedResult = activityJobId
          ? await stoppedTaskResult(activityJobId, index, label, threadId)
          : undefined;
        const terminalError = this.terminalErrors.describe(err);
        const output = stoppedResult?.output ?? terminalError.output;
        const stopped = Boolean(stoppedResult) || taskAbortSignal?.aborted === true;
        await safeFinishDelegation(delegationId, { outcome: 'failed', detail: `${ stopped ? 'stopped' : 'error' }: ${ output }` });
        if (activityJobId) {
          await updateJobTask(activityJobId, index, {
            status: stopped ? 'stopped' : 'error', threadId, finishedAt: Date.now(),
            ...(subStateRef ? await this.operationalSnapshot(task.workspacePath, subStateRef, runLocation === 'container') : {}),
          });
          await emitSubAgentExchange(parentChannel, parentThreadId, {
            direction: 'from_agent',
            agentId:        selector || parentChannel,
            label,
            summary: stopped ? `${ label } was stopped` : `${ label } failed`,
            detail: output,
            status: stopped ? 'stopped' : 'failed',
            jobId: activityJobId,
            taskIndex: index,
            conversationId: threadId,
          });
        }
        taskResult = stoppedResult ?? {
          label,
          status:   'error',
          output,
          threadId,
          errorClass: terminalError.errorClass,
        };
        return taskResult;
      } finally {
        try {
          // Draining (app quit) or an interrupted run is recovered on the next
          // start: close with a reason the shared-workspace detach policy keeps.
          const runtimeDraining = agentExecutionReadiness.draining || subStateRef?.metadata?.runtimeInterrupted === true;
          // Only a shared session uses the draining reason: for a per-agent container it would
          // classify as a shutdown and skip the before-stop hook, which today's path runs.
          const cleanupReason = taskResult?.status === 'completed'
            ? 'delegated-job-completed'
            : runtimeDraining && containerLifecycle?.workspaceMode === 'shared' ? WorkspaceDetachPolicy.RUNTIME_DRAINING : 'delegated-job-finished';
          const cleanupReceipt = await containerLifecycle?.close(cleanupReason);
          if (taskResult && cleanupReceipt) {
            taskResult.cleanupReceipt = cleanupReceipt;
            if (cleanupReceipt.recoveryWorkspacePath) {
              taskResult.output += `\n\n[Container recovery] Guest workspace retained at ${ cleanupReceipt.recoveryWorkspacePath }. ${ cleanupReceipt.workspaceDecisionReason }`;
            }
          }
        } finally {
          endContainerBoot();
          // First, so nothing below can skip it: the loop has ended and the
          // container is closed, so later input (including the completions
          // re-notified below) must take the ordinary dormant-wake path.
          releaseRunnerClaim();
          taskAbortSignal?.removeEventListener('abort', cancelScheduledWait);
          if (activityJobId && !agentExecutionReadiness.draining && !subStateRef?.metadata?.runtimeInterrupted) await agentWaitProvider.cancel(activityJobId, index).catch(() => {});
          if (subStateRef?.metadata) {
            subStateRef.metadata.delegatedRunActive = false;
            subStateRef.metadata.runtimeRunnerActive = false;
          }
          if (activityJobId) {
            if (runnerRegistered) agentJobProvider.workSleepPrevention.taskRunnerEnded(activityJobId, index);
            // Nothing this runner started is still running; drop its live clock and in-flight tools.
            RunActivity.settle(`${ activityJobId }#${ index }`);
          }
          if (subStateRef && (subStateRef as any).__turnTiming === input.turnTiming) delete (subStateRef as any).__turnTiming;
          notifyAgentCompletionsReady(selector || parentChannel, threadId);
          // Deregister from parent's active-sub-agents list so stale threadIds
          // don't receive abort signals after the subagent has already exited
          const parentMeta = (this.state as any)?.metadata;
          if (parentMeta?.activeSubAgentThreadIds) {
            const arr: string[] = parentMeta.activeSubAgentThreadIds;
            const idx = arr.indexOf(threadId);
            if (idx >= 0) arr.splice(idx, 1);
          }
          // Clean up registry to prevent memory leaks
          GraphRegistry.delete(threadId);
        }
      }
    };

    const taskRunner = new HiddenAgentTaskRunner({ execute: executePersistedTask });
    const executeSingle = async(task: SpawnTask, index: number): Promise<AgentJobResult> => {
      const label = task.label || taskAgentSelector(task) || `task-${ index }`;
      const route = jobTasks[index].workerModelRoute;
      const selectedRoute = route?.candidates?.[route.selected];
      const timingRoute = new TurnTimingRouteLabel(cliPinnedModelId).route(task.provider || selectedRoute?.provider, task.model || selectedRoute?.model || null);
      const threadId = `spawn-agent-${ threadSlug(label) }-${ Date.now() }-${ index }`;
      const timingClock = new SystemTurnTimingClock();
      const startedAtMs = timingClock.epochNow();
      const turnTiming = new TurnTiming({
        clock: timingClock,
        perfLog: Logging.perf,
        runId: randomUUID(),
        surface: 'delegated',
        provider: timingRoute.provider,
        model: timingRoute.model,
        threadId,
        jobId: activityJobId ?? null,
        taskIndex: index,
        startedAtMs,
      });
      let outcome: 'ok' | 'error' | 'aborted' = 'error';
      try {
        const result = await taskRunner.run({
          task: jobTasks[index],
          taskIndex: index,
          threadId,
          generation: jobTasks[index].generation ?? 1,
          turnTiming,
        });
        outcome = TurnTimingOutcomePolicy.forDelegatedResult(result.status);
        return result;
      } catch (reason) {
        outcome = taskAbortSignals[index]?.aborted || (reason as any)?.name === 'AbortError' || (reason as any)?.runtimeInterrupted ? 'aborted' : 'error';
        throw reason;
      } finally {
        turnTiming.finish(outcome);
      }
    };

    // ── Execute all tasks (parallel or sequential) ──────────────
    // Each task is committed and offered to the parent as soon as it settles.
    // The final job completion below is bookkeeping only; it never re-delivers.
    const settleTask = async(task: (typeof tasks)[number], index: number): Promise<AgentJobResult> => {
      let result: AgentJobResult;
      try {
        result = await executeSingle(task, index);
      } catch (reason) {
        if ((reason as any)?.runtimeInterrupted) throw reason;
        result = {
          label:    task.label || taskAgentSelector(task) || `task-${ index }`,
          status: 'error',
          output: `Unexpected error: ${ reason }`,
          threadId: '',
        };
      }

      // A settler may already have recorded and delivered this task; only the CAS winner delivers.
      if (activityJobId && !await this.runnerSettlement.settle(activityJobId, index, result)) {
        console.log(`[spawn_agent] Task ${ activityJobId }#${ index } was already settled and delivered; skipping the runner's delivery`);
      }
      return result;
    };

    const executeAll = async(): Promise<AgentJobResult[]> => {
      if (tasks.length === 1 || !parallel) {
        const results: AgentJobResult[] = [];
        for (let i = 0; i < tasks.length; i++) results.push(await settleTask(tasks[i], i));
        return results;
      }
      const outcomes = await Promise.allSettled(tasks.map((task, index) => settleTask(task, index)));
      const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (rejected) throw rejected.reason;
      return outcomes.map(outcome => (outcome as PromiseFulfilledResult<AgentJobResult>).value);
    };

    // ── Async mode: fire and forget ─────────────────────────────
    if (async_) {
      const job = remoteExecutorJob ?? await createJob(jobTasks, parentChannel, parentThreadId, jobOptions);
      if (!remoteExecutorJob && job.deduplicated) {
        this.assertDeduplicatedEffort(tasks, job.tasks);
        if (tasks[0].followUpOf) await (await trackingService()).link({ jobId: job.jobId, taskIndex: 0 }, { followUpOf: tasks[0].followUpOf }, parentThreadId ?? '');
        const response = {
          mode: 'async', jobId: job.jobId, taskCount: tasks.length, parallel,
          deduplicated: true,
          status: job.status,
          message: `A matching labeled spawn already exists with status "${ job.status }"; reused the existing job.`,
        };
        return this.response(response);
      }
      // Wire this job's abort signal in BEFORE launching, so a stop_agent_job
      // call fans out to every sub-agent this job spawns.
      activityJobId = job.jobId;
      for (let index = 0; index < tasks.length; index++) taskAbortSignals[index] = getTaskAbortSignal(job.jobId, index)!;

      // Launch in background — do not await
      const backgroundRun = executeAll()
        .then(async(results) => {
          await completeJob(job.jobId, results);

          const failed = results.find(result => result.status === 'error');
          console.log(`[spawn_agent] Async job ${ job.jobId } ${ failed ? 'failed' : 'completed' } — ${ results.length } result(s), each delivered on settlement`);
        })
        .catch(async(err) => {
          if (err?.runtimeInterrupted || agentExecutionReadiness.draining) return;
          failJob(job.jobId, (err as Error).message);
          console.error(`[spawn_agent] Async job ${ job.jobId } failed:`, err);
          const failedJob = await getJob(job.jobId);
          if (failedJob) await deliverJobCompletion(failedJob, [], -1, (err as Error).message);
        });
      trackHiddenAgentRun(backgroundRun);

      const policy = await budgetPolicyService.read();
      const running = await getRunningWorkerCount();
      const providerPaces = await Promise.all(tasks.map(async task => {
        const definition = taskAgentSelector(task) ? await agentDefinitionService.findBySlug(taskAgentSelector(task)!) : null;
        const provider = task.provider?.trim() || definition?.provider || undefined;
        return { provider, pace: provider ? policy?.providers?.[provider]?.pace ?? null : null, advice: provider ? policy?.providers?.[provider]?.advice : undefined };
      }));
      const warnings = [...new Set(providerPaces.filter(item => item.pace === 'hard-conserve').map(item =>
        `Budgeter warning: ${ item.provider } is hard-conserve. ${ item.advice ?? 'Avoid new work on this provider.' } Explicit provider/model requests are not rerouted.`,
      ))];
      const response = {
        mode:      'async',
        jobId:     job.jobId,
        taskCount: tasks.length,
        parallel,
        agents: { running },
        providerPace: providerPaces.length === 1 ? providerPaces[0].pace : providerPaces,
        ...(warnings.length ? { warning: warnings.join(' ') } : {}),
        message:   `${ tasks.length } sub-agent(s) launched in the background. Results will wake this graph when they finish (check_agent_jobs is the fallback/history read).`,
      };
      return this.response(response);
    }

    // ── Sync mode: block until complete ─────────────────────────
    // Sync launches need a durable job too: otherwise the rail and exchange
    // components would only exist for fire-and-forget work.
    const syncJob = await createJob(jobTasks, parentChannel, parentThreadId, jobOptions);
    if (syncJob.deduplicated) {
      this.assertDeduplicatedEffort(tasks, syncJob.tasks);
      if (tasks[0].followUpOf) await (await trackingService()).link({ jobId: syncJob.jobId, taskIndex: 0 }, { followUpOf: tasks[0].followUpOf }, parentThreadId ?? '');
      return this.response({
        mode: 'sync', jobId: syncJob.jobId, taskCount: syncJob.taskCount,
        parallel, deduplicated: true, status:       syncJob.status,
        message: `A matching labeled spawn already exists with status "${ syncJob.status }"; reused the existing job.`,
      });
    }
    const jobId = syncJob.jobId;
    activityJobId = jobId;
    for (let index = 0; index < tasks.length; index++) taskAbortSignals[index] = getTaskAbortSignal(jobId, index)!;
    let results: AgentJobResult[];
    try {
      results = await trackHiddenAgentRun(executeAll());
    } catch (err) {
      if ((err as any)?.runtimeInterrupted || agentExecutionReadiness.draining) throw executionAbort();
      failJob(syncJob.jobId, (err as Error).message);
      throw err;
    }
    // The caller is reading the results right here; only the durable display /
    // ownership record needs settling, not a background wake.
    await completeJob(syncJob.jobId, results);
    await markCompletionDelivered(syncJob.jobId);
    await safeMarkDelegationsDelivered(delegationIds);

    const allSuccess = results.every(r => r.status === 'completed');
    const policy = await budgetPolicyService.read();
    const running = await getRunningWorkerCount();
    const providerPaces = await Promise.all(tasks.map(async task => {
      const definition = taskAgentSelector(task) ? await agentDefinitionService.findBySlug(taskAgentSelector(task)!) : null;
      const provider = task.provider?.trim() || definition?.provider || undefined;
      return { provider, pace: provider ? policy?.providers?.[provider]?.pace ?? null : null };
    }));

    const formatted = results.map(r =>
      `### ${ r.label } [${ r.status.toUpperCase() }]\n${ r.output }`,
    ).join('\n\n---\n\n');

    return this.response({
      mode: 'sync', jobId: syncJob.jobId, taskCount: tasks.length, parallel,
      agents: { running },
      providerPace: providerPaces.length === 1 ? providerPaces[0].pace : providerPaces,
      results,
      message: tasks.length === 1
        ? results[0].output
        : `${ results.length } sub-agent(s) completed.\n\n${ formatted }`,
    }, allSuccess);
  }
}
