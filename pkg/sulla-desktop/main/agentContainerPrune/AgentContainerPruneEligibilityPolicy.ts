// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentContainerJobIdentity } from './AgentContainerJobIdentity';
import { AgentContainerParkedJobRule } from './AgentContainerParkedJobRule';
import {
  DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_RETENTION_MS,
  DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS,
} from './AgentContainerPruneConfig';

import type {
  AgentContainerInventoryItem,
  AgentContainerPruneEvidence,
  AgentContainerPruneDecision,
  AgentContainerPrunePath,
} from './AgentContainerPruneTypes';

const PROTECTED_CONTAINER_NAMES = [
  'sulla_postgres',
  'sulla_redis',
  'sulla_accounts',
  'sulla_vault',
  'sulla_workflow_manager',
  'sulla_relay',
  'sulla_tools',
  'sulla_files',
  'sulla_files_fuse',
  'sulla_threat_proxy',
  'sulla-host-relay',
] as const;

/** Pure safety policy for legacy/disabled-lifecycle passes; it never permits nonterminal or unknown jobs. */
export class AgentContainerPruneEligibilityPolicy {
  private readonly protectedNames = new Set<string>(PROTECTED_CONTAINER_NAMES);

  constructor(
    retentionMs = DEFAULT_AGENT_CONTAINER_RETENTION_MS,
    private readonly parkedRule = new AgentContainerParkedJobRule(),
    private readonly terminalGraceMs = Math.min(DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS, retentionMs),
    private readonly recoveryGraceMs = Math.min(DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS, retentionMs),
    private readonly lowDiskGraceMs = DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS,
  ) {}

  assess(
    container: AgentContainerInventoryItem,
    evidence: AgentContainerPruneEvidence | undefined,
    now: number,
    path: AgentContainerPrunePath,
  ): AgentContainerPruneDecision {
    if (container.labels['com.sulla.workload'] !== 'agent') return this.skip('not-agent-labelled');
    if (this.protectedNames.has(container.name) || container.labels['com.docker.compose.project'] === 'sulla') {
      return this.skip('protected-container');
    }
    if (!container.name.startsWith('sulla-agent-')) return this.skip('name-prefix-mismatch');
    if (container.running ? container.status !== 'running' : !['exited', 'dead'].includes(container.status)) {
      return this.skip('container-state-not-prunable');
    }

    const jobId = container.labels['com.sulla.job-id'];
    // C8: top-level chat containers are never removed, on any path; only their deps are reclaimed.
    // Spawned tab leads (chat-spawn-*) are delegated tasks and follow their job's state below.
    if (new AgentContainerJobIdentity(jobId).isPlainChat()) return this.skip('chat-never-removed', jobId);

    const taskText = container.labels['com.sulla.task-index'];
    const taskIndex = taskText !== undefined && /^\d+$/.test(taskText) ? Number(taskText) : Number.NaN;
    if (!container.id || !jobId || !Number.isSafeInteger(taskIndex) || taskIndex < 0) return this.skip('job-identity-missing');
    if (!container.persistenceHash) return this.skip('persistence-hash-missing', jobId, taskIndex);
    if (!evidence || evidence.status !== 'found') {
      return this.skip('job-state-unknown', jobId, taskIndex);
    }
    if (this.parkedRule.isParked(evidence)) {
      return this.skip('job-parked', jobId, taskIndex);
    }
    if (!['completed', 'failed', 'stopped', 'cancelled', 'canceled'].includes(evidence.jobStatus)) {
      return this.skip('job-not-terminal', jobId, taskIndex);
    }
    if (!['completed', 'error', 'failed', 'stopped', 'cancelled', 'canceled'].includes(evidence.taskStatus)) {
      return this.skip('task-not-terminal', jobId, taskIndex);
    }
    const eligibleSinceMs = container.running ? evidence.finishedAtMs : container.finishedAtMs;
    if (eligibleSinceMs === null || eligibleSinceMs === undefined || !Number.isFinite(eligibleSinceMs) || eligibleSinceMs <= 0 || eligibleSinceMs > now) {
      return this.skip('invalid-finished-at', jobId, taskIndex);
    }
    const completed = evidence.jobStatus === 'completed' && evidence.taskStatus === 'completed';
    const regularGrace = completed ? this.terminalGraceMs : this.recoveryGraceMs;
    const requiredAge = path === 'pressure' ? Math.min(regularGrace, this.lowDiskGraceMs) : regularGrace;
    if (now - eligibleSinceMs < requiredAge) {
      const failed = ['failed', 'error', 'cancelled', 'canceled'].includes(evidence.jobStatus) || ['failed', 'error', 'cancelled', 'canceled'].includes(evidence.taskStatus);
      const stopped = evidence.jobStatus === 'stopped' || evidence.taskStatus === 'stopped';
      const state = failed ? 'failed' : stopped ? 'stopped' : 'finished';
      return this.skip(`${ path === 'pressure' ? 'low-disk' : state }-grace-not-met`, jobId, taskIndex);
    }

    return { eligible: true, reason: 'eligible', finishedAtMs: eligibleSinceMs, jobId, taskIndex };
  }

  /** Rechecks terminal DB evidence after stopping an already-eligible running container. */
  isTerminalEvidence(evidence: AgentContainerPruneEvidence | undefined): boolean {
    return evidence?.status === 'found' && !this.parkedRule.isParked(evidence) &&
      ['completed', 'failed', 'stopped', 'cancelled', 'canceled'].includes(evidence.jobStatus) &&
      ['completed', 'error', 'failed', 'stopped', 'cancelled', 'canceled'].includes(evidence.taskStatus);
  }

  private skip(reason: string, jobId?: string, taskIndex?: number): AgentContainerPruneDecision {
    return { eligible: false, reason, jobId, taskIndex };
  }
}
