// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';

import type { AgentWorkspaceTaskThreadRow } from '../AgentContainerPruneTypes';

export interface AgentWorkspaceTaskThreadPort {
  taskThreads(): Promise<AgentWorkspaceTaskThreadRow[]>;
}

type TaskThreadRecord = {
  thread_id: string;
  job_id: string;
  task_index: number | string;
  task_status: string;
  finished_at_ms: number | string | null;
  visibility: string | null;
  job_status: string;
};

/**
 * Light read of the normalized agent_job_tasks index: only identity and status columns, never
 * task payloads, so a five-minute prune pass stays cheap.
 */
export class AgentWorkspaceTaskThreadRepository implements AgentWorkspaceTaskThreadPort {
  constructor(private readonly connection: Pick<DesktopPostgresConnection, 'select'>) {}

  async taskThreads(): Promise<AgentWorkspaceTaskThreadRow[]> {
    const rows = await this.connection.select<TaskThreadRecord>(`SELECT t.thread_id, t.job_id, t.task_index,
        t.task_status, t.finished_at_ms, t.visibility, j.status AS job_status
      FROM agent_job_tasks t JOIN agent_jobs j ON j.job_id = t.job_id
      WHERE t.thread_id IS NOT NULL`);

    return rows.flatMap((row) => {
      const taskIndex = Number(row.task_index);
      if (typeof row.thread_id !== 'string' || typeof row.job_id !== 'string' || !Number.isSafeInteger(taskIndex)) return [];
      const finished = row.finished_at_ms === null ? Number.NaN : Number(row.finished_at_ms);

      return [{
        threadId:     row.thread_id,
        jobId:        row.job_id,
        taskIndex,
        taskStatus:   String(row.task_status),
        jobStatus:    String(row.job_status),
        finishedAtMs: Number.isFinite(finished) && finished > 0 ? finished : null,
        visibility:   typeof row.visibility === 'string' ? row.visibility : null,
      }];
    });
  }
}
