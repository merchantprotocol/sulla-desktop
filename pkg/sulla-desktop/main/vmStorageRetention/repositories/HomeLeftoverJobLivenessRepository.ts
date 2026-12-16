// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DesktopPostgresConnection } from '@pkg/agent/app/Database/DesktopPostgresConnection';

/** `live`: running, parked, queued or lost (crash-recoverable). `finished`: every task settled. */
export type HomeLeftoverJobLiveness = 'live' | 'finished';

/** Job ids missing from the returned map are unknown and must be kept. */
export interface HomeLeftoverJobLivenessPort {
  liveness(jobIds: string[]): Promise<Map<string, HomeLeftoverJobLiveness>>;
}

type JobLivenessRecord = {
  job_id:        string;
  job_status:    string | null;
  task_count:    number | string;
  settled_count: number | string;
};

/**
 * Reads the agent job registry for the home-folder leftover janitor. A job is
 * `finished` only when its row exists, the job itself is settled, and it has at
 * least one task and every task is settled. Anything else (queued, running,
 * parked, lost, unknown status) is `live`; a missing row is left out (unknown).
 */
export class HomeLeftoverJobLivenessRepository implements HomeLeftoverJobLivenessPort {
  private static readonly SETTLED_JOB_STATUSES = ['completed', 'failed', 'stopped'];
  private static readonly SETTLED_TASK_STATUSES = ['completed', 'blocked', 'error', 'stopped'];

  constructor(private readonly connection: Pick<DesktopPostgresConnection, 'select'>) {}

  async liveness(jobIds: string[]): Promise<Map<string, HomeLeftoverJobLiveness>> {
    const unique = [...new Set(jobIds.filter(jobId => typeof jobId === 'string' && jobId))];
    const result = new Map<string, HomeLeftoverJobLiveness>();
    if (!unique.length) return result;
    const rows = await this.connection.select<JobLivenessRecord>(`SELECT j.job_id, j.status AS job_status,
        COUNT(t.task_index)::integer AS task_count,
        COUNT(t.task_index) FILTER (WHERE t.task_status = ANY($2::text[]))::integer AS settled_count
      FROM agent_jobs j LEFT JOIN agent_job_tasks t ON t.job_id = j.job_id
      WHERE j.job_id = ANY($1::text[])
      GROUP BY j.job_id, j.status`,
    [unique as unknown as string, HomeLeftoverJobLivenessRepository.SETTLED_TASK_STATUSES as unknown as string]);

    for (const row of rows) {
      if (typeof row.job_id !== 'string') continue;
      const tasks = Number(row.task_count);
      const settled = Number(row.settled_count);
      const jobSettled = HomeLeftoverJobLivenessRepository.SETTLED_JOB_STATUSES.includes(String(row.job_status));
      result.set(row.job_id, jobSettled && tasks > 0 && settled === tasks ? 'finished' : 'live');
    }
    return result;
  }
}
