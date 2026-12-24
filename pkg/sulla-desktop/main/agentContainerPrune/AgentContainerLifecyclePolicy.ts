// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentContainerJobIdentity } from './AgentContainerJobIdentity';
import { AgentContainerParkedJobRule } from './AgentContainerParkedJobRule';
import {
  DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS,
} from './AgentContainerPruneConfig';

import type {
  AgentContainerLifecycleContext,
  AgentContainerLifecycleDecision,
  AgentContainerLifecycleMode,
  AgentContainerLifecycleSettings,
  AgentContainerLifecycleState,
} from './AgentContainerLifecycleTypes';
import type { AgentContainerInventoryItem, AgentContainerPruneEvidence } from './AgentContainerPruneTypes';

const PROTECTED_CONTAINER_NAMES = [
  'sulla_postgres', 'sulla_redis', 'sulla_accounts', 'sulla_vault', 'sulla_workflow_manager', 'sulla_relay',
  'sulla_tools', 'sulla_files', 'sulla_files_fuse', 'sulla_threat_proxy', 'sulla-host-relay',
] as const;

/**
 * Pure C2'/C4'/C8 timing policy. It only decides WHEN a stopped delegated
 * container may be removed: only when the durable job AND task are terminal,
 * after their configured grace (6 h normally, 1 h under disk pressure). A
 * missing job row is not proof of termination. Parked, waiting, running,
 * queued, blocked, lost, unknown and restart-resumable jobs are always kept.
 * Unsafe Git work is backed up by the remover before deletion.
 * Running containers, the current generation of a top-level chat, unknown
 * state and containers with no persistence hash (not wake-serialisable) are
 * always kept; the remover re-checks all of this under the per-hash gate.
 */
export class AgentContainerLifecyclePolicy {
  private readonly protectedNames = new Set<string>(PROTECTED_CONTAINER_NAMES);

  constructor(
    private readonly settings: AgentContainerLifecycleSettings,
    private readonly parkedRule = new AgentContainerParkedJobRule(),
  ) {}

  assess(
    container: AgentContainerInventoryItem,
    evidence: AgentContainerPruneEvidence | undefined,
    now: number,
    mode: AgentContainerLifecycleMode,
    context: AgentContainerLifecycleContext = {},
  ): AgentContainerLifecycleDecision {
    if (container.labels['com.sulla.workload'] !== 'agent') return this.keep('not-agent-labelled');
    if (this.protectedNames.has(container.name) || container.labels['com.docker.compose.project'] === 'sulla') return this.keep('protected-container');
    if (!container.name.startsWith('sulla-agent-')) return this.keep('name-prefix-mismatch');
    const jobId = container.labels['com.sulla.job-id'];
    // Spawned tab leads (chat-spawn-*) are delegated tasks and follow their job's state like any job.
    const isChat = new AgentContainerJobIdentity(jobId).isPlainChat();
    if (isChat && !context.supersededBy) return this.keep('chat-never-removed', jobId);
    if (container.running ? container.status !== 'running' : !['exited', 'dead'].includes(container.status)) {
      return this.keep('container-state-not-prunable');
    }
    const idleSinceMs = container.finishedAtMs;
    const taskText = container.labels['com.sulla.task-index'];
    const taskIndex = taskText !== undefined && /^\d+$/.test(taskText) ? Number(taskText) : Number.NaN;
    if (!container.id || !jobId || !Number.isSafeInteger(taskIndex)) return this.keep('job-identity-missing');
    // Without a persistence hash the remover cannot share the per-hash gate with a wake, so a
    // removal could race a relaunch. Kept in every mode; the low-disk deps step still reclaims it.
    if (!container.persistenceHash) return this.keep('persistence-hash-missing', jobId, taskIndex);

    // A parked or waiting job will wake again: its containers are never removed, in any mode.
    if (this.parkedRule.isParked(evidence)) return this.keep('job-parked', jobId, taskIndex);
    const state = this.stateOf(evidence);
    if (typeof state === 'object') return this.keep(state.keep, jobId, taskIndex);
    // A terminal task can leave its worker container running. Its durable finish time is the only
    // valid idle clock in that case; stopped containers use Docker's FinishedAt as before.
    const eligibleSinceMs = container.running && evidence?.status === 'found' ? evidence.finishedAtMs : idleSinceMs;
    if (eligibleSinceMs === undefined || eligibleSinceMs === null || !Number.isFinite(eligibleSinceMs) || eligibleSinceMs <= 0 || eligibleSinceMs > now) {
      return this.keep('invalid-finished-at', jobId, taskIndex);
    }
    const ageMs = now - eligibleSinceMs;
    const requiredAgeMs = this.timerRetentionMs(state, evidence, mode);
    if (ageMs < requiredAgeMs) return this.keep(`${ mode === 'low-disk' ? 'low-disk' : state }-grace-not-met`, jobId, taskIndex);

    return {
      action: 'remove',
      state: context.supersededBy ? 'superseded' : state,
      reason: mode === 'low-disk' ? 'low-disk' : context.supersededBy ? 'superseded' : state,
      idleSinceMs: eligibleSinceMs,
      jobId,
      taskIndex,
    };
  }

  /**
   * Removal requires both durable statuses to be terminal. Under pressure the
   * configured pressure grace is a shorter minimum, never an immediate bypass.
   */
  private timerRetentionMs(state: AgentContainerLifecycleState, evidence: AgentContainerPruneEvidence | undefined, mode: AgentContainerLifecycleMode): number {
    if (evidence?.status !== 'found') return this.settings.idleRetentionMs;
    const completed = state === 'finished' && evidence.jobStatus === 'completed' && evidence.taskStatus === 'completed';
    const grace = completed ? this.settings.terminalGraceMs : this.settings.recoveryGraceMs;
    const regular = grace ?? (completed ? DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS : DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS);
    return mode === 'low-disk' ? Math.min(regular, this.settings.lowDiskGraceMs ?? DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS) : regular;
  }

  /** The idle state of a container another policy already found removable (legacy timer/pressure path). */
  stateFor(evidence: AgentContainerPruneEvidence | undefined): AgentContainerLifecycleState {
    const state = this.stateOf(evidence);
    return typeof state === 'object' ? 'finished' : state;
  }

  /** Rechecks terminal DB evidence after stopping an already-eligible running container. */
  isTerminalEvidence(evidence: AgentContainerPruneEvidence | undefined): boolean {
    return typeof this.stateOf(evidence) === 'string';
  }

  private stateOf(evidence: AgentContainerPruneEvidence | undefined): AgentContainerLifecycleState | { keep: string } {
    if (!evidence || evidence.status === 'unknown' || evidence.status === 'chat-lifecycle') return { keep: 'job-state-unknown' };
    if (evidence.status === 'missing-job') return { keep: 'job-state-unknown' };
    if (this.parkedRule.isParked(evidence)) return { keep: 'job-parked' };
    const { jobStatus, taskStatus } = evidence;
    if (!['completed', 'stopped', 'failed', 'cancelled', 'canceled'].includes(jobStatus)) return { keep: 'job-not-terminal' };
    if (!['completed', 'stopped', 'error', 'failed', 'cancelled', 'canceled'].includes(taskStatus)) return { keep: 'task-not-terminal' };
    if (['failed', 'error', 'cancelled', 'canceled'].includes(jobStatus) || ['error', 'failed', 'cancelled', 'canceled'].includes(taskStatus)) return 'failed';
    if (jobStatus === 'stopped' || taskStatus === 'stopped') return 'stopped';
    if (jobStatus === 'completed' && taskStatus === 'completed') return 'finished';

    return { keep: 'task-not-terminal' };
  }

  private keep(reason: string, jobId?: string, taskIndex?: number): AgentContainerLifecycleDecision {
    return { action: 'keep', reason, jobId, taskIndex };
  }
}
