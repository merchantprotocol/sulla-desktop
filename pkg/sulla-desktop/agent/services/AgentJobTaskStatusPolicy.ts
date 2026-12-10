// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AGENT_JOB_TASK_STATUSES, type AgentJobTaskStatus } from '../tools/agents/AgentJobTaskStatus';

/** Central classification for durable delegated-task lifecycle states. */
export class AgentJobTaskStatusPolicy {
  private readonly openStatuses: ReadonlySet<AgentJobTaskStatus>;
  private readonly terminalStatuses: ReadonlySet<AgentJobTaskStatus>;

  constructor(statuses: readonly AgentJobTaskStatus[] = AGENT_JOB_TASK_STATUSES) {
    this.openStatuses = new Set<AgentJobTaskStatus>(['queued', 'running', 'parked']);
    this.terminalStatuses = new Set(statuses.filter(status => !this.openStatuses.has(status)));
  }

  isOpen(status: AgentJobTaskStatus): boolean {
    return this.openStatuses.has(status);
  }

  isTerminal(status: AgentJobTaskStatus): boolean {
    return this.terminalStatuses.has(status);
  }

  /** A normally completed worker chat may admit ordinary human follow-up input; closed/failed tasks may not. */
  admitsOrdinaryHumanInput(jobStatus: string, taskStatus: string): boolean {
    if (jobStatus === 'stopped' || jobStatus === 'failed') return false;
    if (taskStatus === 'running' || taskStatus === 'parked') return jobStatus === 'running' || jobStatus === 'parked';
    return taskStatus === 'completed' && (jobStatus === 'running' || jobStatus === 'parked' || jobStatus === 'completed');
  }

  /**
   * True when the thread's delegated task has already completed normally and the
   * chat is eligible for human reuse — never for live, failed, or stopped tasks.
   */
  isCompletedDelegatedOwner(jobStatus: string, taskStatus: string): boolean {
    if (jobStatus === 'stopped' || jobStatus === 'failed') return false;
    if (taskStatus === 'completed') return jobStatus === 'completed' || jobStatus === 'running' || jobStatus === 'parked';
    return jobStatus === 'completed' && !['stopped', 'error', 'lost'].includes(taskStatus);
  }
}
