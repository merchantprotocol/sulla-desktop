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
    if (container.running) return this.skip('container-running');
    if (container.finishedAtMs === null || !Number.isFinite(container.finishedAtMs) || container.finishedAtMs <= 0 || container.finishedAtMs > now) {
      return this.skip('invalid-finished-at');
    }

    const jobId = container.labels['com.sulla.job-id'];
    // R0: a live chat or job keeps its container on every path.
    if (evidence?.status === 'owner-live') return this.skip('owner-live', jobId);
    // C8: top-level chat containers are never removed, on any path; only their deps are reclaimed.
    // Spawned tab leads (chat-spawn-*) are delegated tasks and follow their job's state below.
    if (new AgentContainerJobIdentity(jobId).isPlainChat()) return this.skip('chat-never-removed', jobId);

    if (!['exited', 'dead'].includes(container.status)) return this.skip('container-state-not-prunable');
    const taskText = container.labels['com.sulla.task-index'];
    const taskIndex = taskText !== undefined && /^\d+$/.test(taskText) ? Number(taskText) : Number.NaN;
    if (!container.id || !jobId || !Number.isSafeInteger(taskIndex) || taskIndex < 0) return this.skip('job-identity-missing');
    if (!container.persistenceHash) return this.skip('persistence-hash-missing', jobId, taskIndex);
    const ageMs = now - container.finishedAtMs;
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
    const completed = evidence.jobStatus === 'completed' && evidence.taskStatus === 'completed';
    const regularGrace = completed ? this.terminalGraceMs : this.recoveryGraceMs;
    const requiredAge = path === 'pressure' ? Math.min(regularGrace, this.lowDiskGraceMs) : regularGrace;
    if (ageMs < requiredAge) {
      const failed = ['failed', 'error', 'cancelled', 'canceled'].includes(evidence.jobStatus) || ['failed', 'error', 'cancelled', 'canceled'].includes(evidence.taskStatus);
      const stopped = evidence.jobStatus === 'stopped' || evidence.taskStatus === 'stopped';
      const state = failed ? 'failed' : stopped ? 'stopped' : 'finished';
      return this.skip(`${ path === 'pressure' ? 'low-disk' : state }-grace-not-met`, jobId, taskIndex);
    }

    return { eligible: true, reason: 'eligible', finishedAtMs: container.finishedAtMs, jobId, taskIndex };
  }

  private skip(reason: string, jobId?: string, taskIndex?: number): AgentContainerPruneDecision {
    return { eligible: false, reason, jobId, taskIndex };
  }
}
