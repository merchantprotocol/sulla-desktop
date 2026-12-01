// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJob } from '../tools/agents/jobRegistry';
import type { AgentTaskTabStatus } from '../../shared/agentState/AgentStateSnapshot';

export interface AgentTaskTabMetadata {
  jobId: string;
  taskIndex: number;
  status: AgentTaskTabStatus;
  finishedAt: string | null;
  readOnly: boolean;
  finishNote: string | null;
}

export interface AgentTaskTabMetadataInput {
  jobId: string;
  taskIndex: number;
  status: AgentTaskTabStatus;
  finishedAt: number | string | null;
  live: boolean;
}

/** Projects durable task state into tab metadata without changing the job. */
export class AgentTaskTabMetadataProjector {
  constructor(private readonly localTime: (timestamp: number) => string = timestamp => new Date(timestamp).toLocaleString()) {}

  fromJob(job: AgentJob, taskIndex: number): AgentTaskTabMetadata | null {
    const task = job.tasks[taskIndex];
    if (!task) return null;
    const live = ['running', 'parked'].includes(job.status)
      && ['queued', 'running', 'parked', 'blocked'].includes(task.status);
    const finishedAt = task.finishedAt ?? (live ? null : job.finishedAt);

    return this.project({ jobId: job.jobId, taskIndex, status: task.status, finishedAt, live });
  }

  project(input: AgentTaskTabMetadataInput): AgentTaskTabMetadata {
    const finishedAtMs = this.timestamp(input.finishedAt);
    const finishedAt = finishedAtMs === null ? null : new Date(finishedAtMs).toISOString();

    return {
      jobId: input.jobId,
      taskIndex: input.taskIndex,
      status: input.status,
      finishedAt,
      readOnly: !input.live,
      finishNote: !input.live && finishedAtMs !== null
        ? `This agent finished ${ input.status } at ${ this.localTime(finishedAtMs) }`
        : null,
    };
  }

  private timestamp(value: number | string | null): number | null {
    if (value === null) return null;
    const timestamp = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(timestamp) ? timestamp : null;
  }
}
