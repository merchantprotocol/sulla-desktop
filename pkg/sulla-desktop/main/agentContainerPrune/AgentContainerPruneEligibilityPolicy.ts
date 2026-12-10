// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DEFAULT_AGENT_CONTAINER_RETENTION_MS } from './AgentContainerPruneConfig';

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

/** Pure safety policy. Unknown identity or job state is always a skip. */
export class AgentContainerPruneEligibilityPolicy {
  private readonly protectedNames = new Set<string>(PROTECTED_CONTAINER_NAMES);

  constructor(private readonly retentionMs = DEFAULT_AGENT_CONTAINER_RETENTION_MS) {}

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
    if (jobId?.startsWith('chat-')) {
      if (!container.id || jobId.length <= 'chat-'.length) return this.skip('chat-identity-missing', jobId);
      if (container.status !== 'exited' && container.status !== 'dead') return this.skip('chat-container-state-not-terminal', jobId);
      if (evidence?.status !== 'chat-lifecycle') return this.skip('chat-lifecycle-evidence-missing', jobId);

      const ageMs = now - container.finishedAtMs;
      if (path === 'timer' && ageMs < this.retentionMs) return this.skip('retention-not-met', jobId);

      return { eligible: true, reason: 'eligible', finishedAtMs: container.finishedAtMs, jobId };
    }

    if (!['exited', 'dead', 'created'].includes(container.status)) return this.skip('container-state-not-prunable');
    const taskText = container.labels['com.sulla.task-index'];
    const taskIndex = taskText !== undefined && /^\d+$/.test(taskText) ? Number(taskText) : Number.NaN;
    if (!container.id || !jobId || !Number.isSafeInteger(taskIndex) || taskIndex < 0) return this.skip('job-identity-missing');
    const ageMs = now - container.finishedAtMs;
    if (!evidence || (evidence.status !== 'found' && evidence.status !== 'missing-job')) {
      return this.skip('job-state-unknown', jobId, taskIndex);
    }
    // Terminal job rows expire; a confirmed missing row cannot authorize pruning until the same retention age.
    if (evidence.status === 'missing-job' && ageMs <= this.retentionMs) {
      return this.skip('job-record-missing-too-young', jobId, taskIndex);
    }
    if (evidence.status === 'found' && !['completed', 'failed', 'stopped'].includes(evidence.jobStatus)) {
      return this.skip('job-not-terminal', jobId, taskIndex);
    }
    if (evidence.status === 'found' && !['completed', 'blocked', 'error', 'stopped', 'lost'].includes(evidence.taskStatus)) {
      return this.skip('task-not-terminal', jobId, taskIndex);
    }

    // A never-started container is an orphan from create/start, not a completed worker.
    // Retain it for the same minimum age on both paths to avoid racing startup.
    if (container.status === 'created' && ageMs < this.retentionMs) {
      return this.skip('created-container-too-young', jobId, taskIndex);
    }
    if (path === 'timer' && ageMs < this.retentionMs) return this.skip('retention-not-met', jobId, taskIndex);

    return { eligible: true, reason: 'eligible', finishedAtMs: container.finishedAtMs, jobId, taskIndex };
  }

  private skip(reason: string, jobId?: string, taskIndex?: number): AgentContainerPruneDecision {
    return { eligible: false, reason, jobId, taskIndex };
  }
}
