// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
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
 * container may be removed: any non-running agent container (parked,
 * finished, stopped or failed) idle for the one idle retention (24 h by
 * default), or any of them at once under low disk. There is no save step.
 * Running containers, top-level chats, unknown state and containers with no
 * persistence hash (not wake-serialisable) are always kept; the
 * remover re-checks all of this under the per-hash gate.
 */
export class AgentContainerLifecyclePolicy {
  private readonly protectedNames = new Set<string>(PROTECTED_CONTAINER_NAMES);

  constructor(private readonly settings: AgentContainerLifecycleSettings) {}

  assess(
    container: AgentContainerInventoryItem,
    evidence: AgentContainerPruneEvidence | undefined,
    now: number,
    mode: AgentContainerLifecycleMode,
  ): AgentContainerLifecycleDecision {
    if (container.labels['com.sulla.workload'] !== 'agent') return this.keep('not-agent-labelled');
    if (this.protectedNames.has(container.name) || container.labels['com.docker.compose.project'] === 'sulla') return this.keep('protected-container');
    if (!container.name.startsWith('sulla-agent-')) return this.keep('name-prefix-mismatch');
    if (container.running) return this.keep('container-running');
    const jobId = container.labels['com.sulla.job-id'];
    if (jobId?.startsWith('chat-')) return this.keep('chat-never-removed', jobId);
    if (!['exited', 'dead', 'created'].includes(container.status)) return this.keep('container-state-not-prunable');
    const idleSinceMs = container.finishedAtMs;
    if (idleSinceMs === null || !Number.isFinite(idleSinceMs) || idleSinceMs <= 0 || idleSinceMs > now) return this.keep('invalid-finished-at');
    const taskText = container.labels['com.sulla.task-index'];
    const taskIndex = taskText !== undefined && /^\d+$/.test(taskText) ? Number(taskText) : Number.NaN;
    if (!container.id || !jobId || !Number.isSafeInteger(taskIndex)) return this.keep('job-identity-missing');
    // Without a persistence hash the remover cannot share the per-hash gate with a wake, so a
    // removal could race a relaunch. Kept in every mode; the low-disk deps step still reclaims it.
    if (!container.persistenceHash) return this.keep('persistence-hash-missing', jobId, taskIndex);

    const ageMs = now - idleSinceMs;
    if (container.status === 'created' && ageMs < this.settings.idleRetentionMs) return this.keep('created-container-too-young', jobId, taskIndex);
    const state = this.stateOf(evidence, ageMs);
    if (typeof state === 'object') return this.keep(state.keep, jobId, taskIndex);

    if (mode === 'timer' && ageMs < this.settings.idleRetentionMs) return this.keep(`${ state }-timer-not-met`, jobId, taskIndex);

    return {
      action: 'remove',
      state,
      reason: mode === 'low-disk' ? 'low-disk' : state,
      idleSinceMs,
      jobId,
      taskIndex,
    };
  }

  /** The idle state of a container another policy already found removable (legacy timer/pressure path). */
  stateFor(evidence: AgentContainerPruneEvidence | undefined): AgentContainerLifecycleState {
    const state = this.stateOf(evidence, Number.POSITIVE_INFINITY);
    return typeof state === 'object' ? 'finished' : state;
  }

  private stateOf(evidence: AgentContainerPruneEvidence | undefined, ageMs: number): AgentContainerLifecycleState | { keep: string } {
    if (!evidence || evidence.status === 'unknown' || evidence.status === 'chat-lifecycle') return { keep: 'job-state-unknown' };
    // A missing durable row is only trusted after the idle retention, as before.
    if (evidence.status === 'missing-job') {
      return ageMs > this.settings.idleRetentionMs ? 'finished' : { keep: 'job-record-missing-too-young' };
    }
    const { jobStatus, taskStatus } = evidence;
    if (taskStatus === 'parked' && (jobStatus === 'running' || jobStatus === 'parked')) return 'parked';
    if (taskStatus === 'queued' || taskStatus === 'running' || taskStatus === 'parked') return { keep: 'task-not-terminal' };
    if (taskStatus === 'error') return 'failed';
    if (taskStatus === 'stopped' || taskStatus === 'lost') return 'stopped';
    if (taskStatus === 'completed' || taskStatus === 'blocked') {
      if (jobStatus === 'failed') return 'failed';
      if (jobStatus === 'stopped') return 'stopped';
      return 'finished';
    }

    return { keep: 'task-not-terminal' };
  }

  private keep(reason: string, jobId?: string, taskIndex?: number): AgentContainerLifecycleDecision {
    return { action: 'keep', reason, jobId, taskIndex };
  }
}
