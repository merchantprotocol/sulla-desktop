// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentContainerJobIdentity } from './AgentContainerJobIdentity';
import { AgentContainerParkedJobRule } from './AgentContainerParkedJobRule';
import { AgentTaskTerminalStatusRule } from './AgentTaskTerminalStatusRule';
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
 * returned-blocked task is terminal only when its job is terminal and gets the
 * recovery grace. A confirmed missing job row counts only after idle retention.
 * Parked/waiting work and every nonterminal or unknown job/task remain kept.
 * Unsafe Git work is backed up by the remover before deletion.
 * Top-level chat containers follow assessChat. Running containers, unknown
 * state and containers with no persistence hash (not wake-serialisable) are
 * always kept; the remover re-checks all of this under the per-hash gate.
 */
export class AgentContainerLifecyclePolicy {
  private readonly protectedNames = new Set<string>(PROTECTED_CONTAINER_NAMES);

  constructor(
    private readonly settings: AgentContainerLifecycleSettings,
    private readonly parkedRule = new AgentContainerParkedJobRule(),
    private readonly terminalStatusRule = new AgentTaskTerminalStatusRule(),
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
    if (container.running) return this.keep('container-running');
    const jobId = container.labels['com.sulla.job-id'];
    // R0: a live chat or job keeps its container in every mode, superseded or not.
    if (evidence?.status === 'owner-live') return this.keep('owner-live', jobId);
    if (!['exited', 'dead'].includes(container.status)) return this.keep('container-state-not-prunable');
    const idleSinceMs = container.finishedAtMs;
    if (idleSinceMs === null || !Number.isFinite(idleSinceMs) || idleSinceMs <= 0 || idleSinceMs > now) return this.keep('invalid-finished-at');
    const taskText = container.labels['com.sulla.task-index'];
    const taskIndex = taskText !== undefined && /^\d+$/.test(taskText) ? Number(taskText) : Number.NaN;
    if (!container.id || !jobId || !Number.isSafeInteger(taskIndex)) return this.keep('job-identity-missing');
    // Without a persistence hash the remover cannot share the per-hash gate with a wake, so a
    // removal could race a relaunch. Kept in every mode; the low-disk deps step still reclaims it.
    if (!container.persistenceHash) return this.keep('persistence-hash-missing', jobId, taskIndex);

    const ageMs = now - idleSinceMs;
    // Spawned tab leads (chat-spawn-*) are delegated tasks and follow their job's state like any job.
    if (new AgentContainerJobIdentity(jobId).isPlainChat()) return this.assessChat(evidence, ageMs, idleSinceMs, mode, context, jobId, taskIndex);
    // A parked or waiting job will wake again: its containers are never removed, in any mode.
    if (this.parkedRule.isParked(evidence)) return this.keep('job-parked', jobId, taskIndex);
    // Job rows are only deleted once terminal and settled (AgentJobRetentionRepository), so a confirmed
    // missing row is trusted as finished after the full idle retention; Git safety still applies.
    if (evidence?.status === 'missing-job' && ageMs < this.settings.idleRetentionMs) return this.keep('job-record-missing-too-young', jobId, taskIndex);
    const state = this.stateOf(evidence);
    if (typeof state === 'object') return this.keep(state.keep, jobId, taskIndex);
    const requiredAgeMs = this.timerRetentionMs(state, evidence, mode);
    if (ageMs < requiredAgeMs) return this.keep(`${ mode === 'low-disk' ? 'low-disk' : state }-grace-not-met`, jobId, taskIndex);

    return {
      action: 'remove',
      state: context.supersededBy ? 'superseded' : state,
      reason: mode === 'low-disk' ? 'low-disk' : context.supersededBy ? 'superseded' : state,
      idleSinceMs,
      jobId,
      taskIndex,
    };
  }

  /**
   * A top-level chat container exits when its thread goes idle; the next turn restarts the newest
   * exited generation, or creates a fresh one when none is left (the chat's provider session and
   * history live outside the container; only the container-local checkout is in the layer, which
   * the remover proves pushed or backs up first). So an exited chat container is removable after
   * the terminal grace (shorter under disk pressure) when its thread owns no nonterminal delegated
   * job, and an older generation a newer one superseded is removable after the same grace whatever
   * the thread is doing, because recovery never resumes it again. Unknown thread state keeps it, superseded or not.
   */
  private assessChat(
    evidence: AgentContainerPruneEvidence | undefined,
    ageMs: number,
    idleSinceMs: number,
    mode: AgentContainerLifecycleMode,
    context: AgentContainerLifecycleContext,
    jobId: string,
    taskIndex: number,
  ): AgentContainerLifecycleDecision {
    // Unknown state (an unreadable thread, or a thread label that disagrees with chat-<thread>) keeps
    // even a superseded generation: supersession only waives an active thread, never missing evidence.
    if (evidence?.status !== 'chat-lifecycle') return this.keep('chat-thread-state-unknown', jobId, taskIndex);
    if (evidence.threadActive && !context.supersededBy) return this.keep('chat-thread-active', jobId, taskIndex);
    const regular = this.settings.terminalGraceMs ?? DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS;
    const requiredAgeMs = mode === 'low-disk' ? Math.min(regular, this.settings.lowDiskGraceMs ?? DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS) : regular;
    if (ageMs < requiredAgeMs) return this.keep(`${ mode === 'low-disk' ? 'low-disk' : 'idle-chat' }-grace-not-met`, jobId, taskIndex);
    const state: AgentContainerLifecycleState = context.supersededBy ? 'superseded' : 'idle-chat';

    return { action: 'remove', state, reason: mode === 'low-disk' ? 'low-disk' : state, idleSinceMs, jobId, taskIndex };
  }

  /**
   * Removal requires a terminal job and terminal task. Returned-blocked tasks
   * are terminal only with a terminal job and always use recovery grace. Under
   * pressure the configured pressure grace is a shorter minimum, never a bypass.
   */
  private timerRetentionMs(state: AgentContainerLifecycleState, evidence: AgentContainerPruneEvidence | undefined, mode: AgentContainerLifecycleMode): number {
    if (evidence?.status !== 'found') return this.settings.idleRetentionMs;
    const completed = state === 'finished' && this.terminalStatusRule.isCompleted(evidence.jobStatus, evidence.taskStatus);
    const grace = completed ? this.settings.terminalGraceMs : this.settings.recoveryGraceMs;
    const regular = grace ?? (completed ? DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS : DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS);
    return mode === 'low-disk' ? Math.min(regular, this.settings.lowDiskGraceMs ?? DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS) : regular;
  }

  /** The idle state of a container another policy already found removable (legacy timer/pressure path). */
  stateFor(evidence: AgentContainerPruneEvidence | undefined): AgentContainerLifecycleState {
    const state = this.stateOf(evidence);
    return typeof state === 'object' ? 'finished' : state;
  }

  private stateOf(evidence: AgentContainerPruneEvidence | undefined): AgentContainerLifecycleState | { keep: string } {
    if (evidence?.status === 'owner-live') return { keep: 'owner-live' };
    if (!evidence || evidence.status === 'unknown' || evidence.status === 'chat-lifecycle') return { keep: 'job-state-unknown' };
    if (evidence.status === 'missing-job') return 'finished';
    if (this.parkedRule.isParked(evidence)) return { keep: 'job-parked' };
    const { jobStatus, taskStatus } = evidence;
    if (!this.terminalStatusRule.isTerminalJobStatus(jobStatus)) return { keep: 'job-not-terminal' };
    if (!this.terminalStatusRule.isTerminalTaskStatus(jobStatus, taskStatus)) return { keep: 'task-not-terminal' };
    if (this.terminalStatusRule.isFailed(jobStatus, taskStatus)) return 'failed';
    if (this.terminalStatusRule.isStopped(jobStatus, taskStatus)) return 'stopped';
    if (this.terminalStatusRule.isCompleted(jobStatus, taskStatus) || this.terminalStatusRule.isReturnedBlocked(jobStatus, taskStatus)) return 'finished';

    return { keep: 'task-not-terminal' };
  }

  private keep(reason: string, jobId?: string, taskIndex?: number): AgentContainerLifecycleDecision {
    return { action: 'keep', reason, jobId, taskIndex };
  }
}
