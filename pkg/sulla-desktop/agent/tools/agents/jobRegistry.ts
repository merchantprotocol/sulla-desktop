// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Registry for tracking async sub-agent jobs.
 *
 * Two layers, one owner (mirrors the SullaSettingsModel philosophy —
 * the model owns persistence, callers never touch the store directly):
 *   • In-memory Map — the hot cache; source of truth while the app runs.
 *   • Postgres agent_jobs table (migration 0043) — write-through copy so
 *     a restart no longer silently loses running jobs and their results.
 *
 * On first use after boot, stale 'running' rows are swept to 'failed'
 * ("app restarted mid-job") so check_agent_jobs answers honestly instead
 * of "not found". AbortControllers are in-memory ONLY — a signal cannot
 * survive a restart, and after the boot sweep a restarted job is
 * correctly reported dead, so nothing needs one.
 *
 * Jobs are cleaned up after retrieval or after a TTL (1 hour) — this is
 * operational state, not history; rows are really deleted.
 *
 * Every delegation is a job, hidden or tabbed. A tab job holds exactly one
 * task: a live chat tab the human can join. It stays 'running' across turns
 * and app restarts until its child returns its contract or someone stops it,
 * so the boot sweep leaves tab jobs alone.
 */

import { agentJobProvider } from '../../app/Providers/AgentJobServiceProvider';

import type { AgentJobTaskStatus } from './AgentJobTaskStatus';
import type { AgentContractSpec } from './contract';
import type { ResultTracking } from '../../../shared/agentResults/AgentResultCard';

export { AGENT_JOB_TASK_STATUSES, type AgentJobTaskStatus } from './AgentJobTaskStatus';

export type AgentJobVisibility = 'hidden' | 'tab';

export interface AgentJobResult {
  label:    string;
  status:   'completed' | 'blocked' | 'error' | 'stopped';
  output:   string;
  threadId: string;
  /** Original exception class preserved for terminal failures. */
  errorClass?: string;
  /** Contract name and the structured value the child returned, if it did. */
  contract?: string;
  result?:   unknown;
  /** Guest cleanup/recovery disposition for container-backed workers. */
  cleanupReceipt?: {
    removedGuestPaths:       string[];
    retainedGuestPaths:      string[];
    recoveryWorkspacePath?:  string;
    workspaceDecisionReason: string;
  };
}

/** Sanitized, durable evidence captured immediately before a CLI stall is terminated. */
export interface AgentCliStallEvidence {
  recordedAt: string;
  provider: 'codex' | 'claude-code';
  jobId: string;
  taskIndex: number;
  threadId: string;
  events: Array<{ timestamp: string; type: string }>;
  toolsInFlight: Array<{ name: string; startedAt: string }>;
  child: { pid: number | null; providerPid: number | null; alive: boolean; exitCode: number | null; signal: NodeJS.Signals | null };
  stderrTail: string;
  lastProviderRetry: { status: 429 | 503; timestamp: string } | null;
  promptLength: number;
  processRssBytes: number | null;
  cgroupMemory: { currentBytes: number | null; maxBytes: number | 'max' | null } | null;
  suspendMarks: { lastSuspendAt: string | null; lastResumeAt: string | null };
  appStartedAt: string;
}

export interface AgentParentLifecycleNotice {
  id: string;
  channel: string;
  threadId: string;
  state: 'parked' | 'blocked' | 'failed' | 'stopped' | 'paused' | 'lost' | 'unknown';
  reason: 'scheduled-wait' | 'waiting-on-children' | 'blocked' | 'failed' | 'stopped' | 'paused' | 'lost' | 'unknown';
  dependency?: { kind: 'live-children'; count: number };
  generation: number;
  createdAt: number;
  /** A short settlement grace lets the existing completion path replace a duplicate lifecycle wake. */
  deliverAfter?: number;
}

export interface AgentJobTask extends ResultTracking {
  /** Fingerprint of source supplied by Sulla for an independent inline review. */
  inlineReviewDigest?: string;
  /** Original implementation and byte fingerprint supplied to an acceptance worker. */
  inlineAcceptanceSource?: import('../../../shared/agentResults/AgentResultCard').ResultReference & { digest: string };
  workflowStep?: import('../../../shared/productOwnerWorkflow').DelegatedWorkflowStep;
  responseModels?: import('../../../shared/agentState/AgentModelStatus').AgentModelStatusValue[];
  agentId:    string;
  label:      string;
  prompt:     string;
  /** Per-run routing overrides required to rehydrate this exact agent. */
  workerModelRoute?:      import('../../languagemodels/workerModelBindings').WorkerModelRoute;
  /** Selection on the original, inherited execution path, preserved for a parked wake. */
  inheritedModel?: import('../../languagemodels/modelRouter').ModelCandidate;
  /** Exact worker CLI selection captured when this task was created; absent on legacy tasks. */
  providerCliSnapshot?:   import('../../../shared/providerCliSelection').ProviderCliSnapshot;
  /** Durable identity of the first user input that started this task's current generation. */
  inputProducerId?: string;
  /** Binds a remote request id to the exact durable executor payload across interrupted inserts/retries. */
  remoteRequestFingerprint?: string;
  provider?: string;
  model?: string;
  effort?:                string;
  modelDecision?: import('../../languagemodels/modelPrecedence').ModelDecision;
  /** Route-independent exact override marker, including Grok's approved subscription identity. */
  modelOverride?: { provider: string; model: string; connections?: Record<string, string> };
  runLocation?: 'vm' | 'container' | 'remote';
  /** Durable mirror marker. Remote tasks are never claimed by local runner recovery. */
  remote?: { deviceId: string; requestId: string; remoteJobId?: string; remoteTaskIndex?: number; runLocation?: 'vm' | 'container' };
  lifecycleStatus?: string;
  stateReason?: string;
  /** Per-launch "Run sandboxed" override; undefined defers to the agent definition. */
  sandboxed?: boolean;
  /** Per-launch shared-workspace repo (canonical owner/name). */
  workspaceRepo?: string;
  /** Per-launch requested branch in workspaceRepo. Distinct from `branch`, the branch observed for workspacePath. */
  workspaceBranch?: string;
  /** Per-launch workspace need override (spawn_agent `workspace`): code or none. */
  workspaceNeed?: import('../../services/workspaces/WorkspaceNeedPolicy').WorkspaceNeed;
  /** The first launch's workspace decision; every later launch of this task reuses it (TaskWorkspacePin). */
  workspaceDecision?: import('../../services/workspaces/WorkspaceNeedPolicy').WorkspaceNeedDecision;
  /** The mode the first lifecycle actually ran in; resumes are pinned to it (AgentContainerLifecycleRun.pinnedWorkspaceMode). */
  workspaceMode?: import('../../services/workspaces/TaskWorkspacePin').PinnedWorkspaceMode;
  workspacePath?: string;
  /** Git branch observed for workspacePath when the task was launched. */
  branch?: string;
  /** Bounded final-message checkpoint; this is not the worker transcript. */
  lastState?: import('../../app/Services/AgentTaskOperationalSnapshot').AgentTaskLastState;
  /** Restart recovery attempts already consumed. */
  restartResumeCount?: number;
  /** Projects task this child was launched to work, when explicitly supplied. */
  taskId?:    string;
  status:     AgentJobTaskStatus;
  /** How its parent launched this task; sync children leave that parent blocked until settlement. */
  spawnMode?: 'sync' | 'async';
  threadId?:  string;
  startedAt?: number;
  finishedAt?: number;
  dismissed?:  boolean;
  visibility?: AgentJobVisibility;
  contract?:   AgentContractSpec;
  /** Delegation depth of the child (1 = launched by a top-level chat). */
  depth?:      number;
  /** Set once the child called return_result with a contract-valid value. */
  result?:     unknown;
  /** Immutable, parent-facing snapshot of the first accepted return, before its runner settles. */
  acceptedResult?: AgentJobResult;
  summary?:    string;
  returnedAt?: number;
  /** Settled result persisted as soon as this task finishes. */
  completion?: AgentJobResult;
  /** Set only after this task's contract is dispatched into a parent turn. */
  completionDeliveredAt?: number;
  /** A hidden child the human opened as a chat tab mid-run. */
  promotedToTab?: boolean;
  /** The visibility the caller asked for when it was downgraded (never silent). */
  requestedVisibility?: 'tab';
  /** Why a requested tab ran hidden instead (see TabVisibilityResolver). */
  downgradeReason?: string;
  /** An agent's foreground-tab request and its outcome (AgentTabForegroundPolicy); absent means background. */
  foregroundRequest?: { granted: boolean; reason: string; refusal?: string; message: string; decidedAt: number };
  stoppedBy?: { agentId: string; threadId: string } | { system: string } | 'human';
  stopReason?: string;
  /** Durable leaf-worker wait details while status is parked. */
  waitReason?: string;
  /** Number of open direct child tasks this task was waiting on when parked. */
  waitingOnChildren?: number;
  /** Atomic, per-transition outbox; cleared only after the durable parent inbox accepts the notice. */
  parentLifecycleNotices?: AgentParentLifecycleNotice[];
  /** A stopped-task lifecycle notice owns the parent wake; late results remain persisted but do not notify twice. */
  parentLifecycleWakeOwner?: 'lifecycle';
  /** Consecutive delegated wake turns that produced no assistant output. */
  emptyWakeCount?: number;
  /** Durable settlement state: the one contract reminder was sent (survives restarts and dormant wakes). */
  reminderSent?: boolean;
  /** Durable settlement state: auto-parks taken for turns that ended without returning. */
  autoParkCount?: number;
  /** Consecutive turns that ended with only "[SILENT]" and no tool call. */
  silentTurnCount?: number;
  /** Stable input ids a no_progress_park already consumed; a wake carrying only these is ignored. */
  consumedInputIds?: string[];
  /** Set once a no_progress_park raised its one manager blocker; cleared when fresh input resumes the task. */
  noProgressBlockerPostedAt?: number;
  wakeAt?: number;
  /** Last executor heartbeat/progress time, including remote ephemeral ticks. */
  lastActivityAt?: number;
  /** Monotonic execution generation; legacy tasks are generation 1. */
  generation?: number;
  /** Number of manager-requested reopen claims. */
  reopenCount?: number;
  /** Opaque ownership token while a reopened generation is active. */
  reopenLeaseId?: string;
  /** Why a Codex/Claude CLI stall was declared; never includes tool arguments or prompt content. */
  cliStallEvidence?: AgentCliStallEvidence;
}

export interface OrphanedChildNotice {
  childJobId: string;
  taskIndex: number;
  managerThreadId: string;
  managerStatus: 'completed' | 'failed' | 'stopped';
  results: AgentJobResult[];
  recordedAt: number;
}

export interface AgentJob {
  jobId:      string;
  status:     'running' | 'parked' | 'completed' | 'failed' | 'stopped';
  createdAt:  number;
  finishedAt: number | null;
  taskCount:  number;
  results:    AgentJobResult[];
  tasks:      AgentJobTask[];
  error?:     string;
  parentChannel?: string;
  parentThreadId?: string;
  parentAgentId?: string;
  /** Normalized relational parent task identity populated by persistence. */
  parentJobId?: string | null;
  parentTaskIndex?: number | null;
  /** True when spawned from a reused completed delegated chat; detached from the finished job's lineage. */
  parentJobDetached?: boolean;
  visibility?: AgentJobVisibility;
  projectTaskIds?: string[];
  completionDeliveredAt?: number | null;
  waitingOnChildren?: number;
  restartResumeCount?: number;
  dismissedAt?: number | null;
  stoppedBy?: { agentId: string; threadId: string } | { system: string } | 'human';
  stopReason?: string;
  orphanedChildNotices?: OrphanedChildNotice[];
  /** Set only on the in-memory response when a spawn retry reused a recent job. */
  deduplicated?: boolean;
}

export interface CreateJobOptions {
  visibility?:    AgentJobVisibility;
  parentAgentId?: string;
  /** Explicit label used to make a spawn retry idempotent; absent means no dedupe. */
  dedupeLabel?: string;
}

export const MAX_SUBAGENT_DEPTH = 3;

export const createJob = (...args: Parameters<typeof agentJobProvider.service.createJob>) => agentJobProvider.service.createJob(...args);
export const updateJobTask = (...args: Parameters<typeof agentJobProvider.service.updateJobTask>) => agentJobProvider.service.updateJobTask(...args);
export const getJobsForParentThread = (...args: Parameters<typeof agentJobProvider.service.getJobsForParentThread>) => agentJobProvider.service.getJobsForParentThread(...args);
export const dismissJobTask = (...args: Parameters<typeof agentJobProvider.service.dismissJobTask>) => agentJobProvider.service.dismissJobTask(...args);
export const getTaskAbortSignal = (...args: Parameters<typeof agentJobProvider.service.getTaskAbortSignal>) => agentJobProvider.service.getTaskAbortSignal(...args);
export const abortJob = (...args: Parameters<typeof agentJobProvider.service.abortJob>) => agentJobProvider.service.abortJob(...args);
export const stopJobTask = (...args: Parameters<typeof agentJobProvider.service.stopJobTask>) => agentJobProvider.service.stopJobTask(...args);
export const stoppedTaskResult = (...args: Parameters<typeof agentJobProvider.service.stoppedTaskResult>) => agentJobProvider.service.stoppedTaskResult(...args);
export const authorizeJobStop = (...args: Parameters<typeof agentJobProvider.service.authorizeJobStop>) => agentJobProvider.service.authorizeJobStop(...args);
export const stopJobCascade = (...args: Parameters<typeof agentJobProvider.service.stopJobCascade>) => agentJobProvider.service.stopJobCascade(...args);
export const getJob = (...args: Parameters<typeof agentJobProvider.service.getJob>) => agentJobProvider.service.getJob(...args);
export const boundJobList = (...args: Parameters<typeof agentJobProvider.service.boundJobList>) => agentJobProvider.service.boundJobList(...args);
export const getJobsForList = (...args: Parameters<typeof agentJobProvider.service.getJobsForList>) => agentJobProvider.service.getJobsForList(...args);
export const getLiveJobsForRoster = (...args: Parameters<typeof agentJobProvider.service.getLiveJobsForRoster>) => agentJobProvider.service.getLiveJobsForRoster(...args);
export const getRunningWorkerCount = () => agentJobProvider.service.runningWorkerCount();
export const parkJobTask = (...args: Parameters<typeof agentJobProvider.service.parkJobTask>) => agentJobProvider.service.parkJobTask(...args);
export const resumeParkedJob = (...args: Parameters<typeof agentJobProvider.service.resumeParkedJob>) => agentJobProvider.service.resumeParkedJob(...args);
export const completeJob = (...args: Parameters<typeof agentJobProvider.service.completeJob>) => agentJobProvider.service.completeJob(...args);
export const recordTaskCompletion = (...args: Parameters<typeof agentJobProvider.service.recordTaskCompletion>) => agentJobProvider.service.recordTaskCompletion(...args);
export const recordTaskCompletionOnce = (...args: Parameters<typeof agentJobProvider.service.recordTaskCompletionOnce>) => agentJobProvider.service.recordTaskCompletionOnce(...args);
export const markTaskCompletionDelivered = (...args: Parameters<typeof agentJobProvider.service.markTaskCompletionDelivered>) => agentJobProvider.service.markTaskCompletionDelivered(...args);
export const markCompletionDelivered = (...args: Parameters<typeof agentJobProvider.service.markCompletionDelivered>) => agentJobProvider.service.markCompletionDelivered(...args);
export const getPendingCompletions = (...args: Parameters<typeof agentJobProvider.service.getPendingCompletions>) => agentJobProvider.service.getPendingCompletions(...args);
export const findTaskByThread = (...args: Parameters<typeof agentJobProvider.service.findTaskByThread>) => agentJobProvider.service.findTaskByThread(...args);
export const delegationDepthForThread = (...args: Parameters<typeof agentJobProvider.service.delegationDepthForThread>) => agentJobProvider.service.delegationDepthForThread(...args);
export const resolveAgentDepth = (...args: Parameters<typeof agentJobProvider.service.resolveAgentDepth>) => agentJobProvider.service.resolveAgentDepth(...args);
export const countOpenTabJobs = (...args: Parameters<typeof agentJobProvider.service.countOpenTabJobs>) => agentJobProvider.service.countOpenTabJobs(...args);
export const recordTaskReturn = (...args: Parameters<typeof agentJobProvider.service.recordTaskReturn>) => agentJobProvider.service.recordTaskReturn(...args);
export const markTaskPromoted = (...args: Parameters<typeof agentJobProvider.service.markTaskPromoted>) => agentJobProvider.service.markTaskPromoted(...args);
export const clearPromotedTaskForTab = (...args: Parameters<typeof agentJobProvider.service.clearPromotedTaskForTab>) => agentJobProvider.service.clearPromotedTaskForTab(...args);
export const failJob = (...args: Parameters<typeof agentJobProvider.service.failJob>) => agentJobProvider.service.failJob(...args);
