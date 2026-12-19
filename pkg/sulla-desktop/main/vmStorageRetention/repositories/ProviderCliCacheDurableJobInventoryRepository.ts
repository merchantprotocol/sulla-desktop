// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '@pkg/agent/database/PostgresClient';
import { AgentTaskReopenPolicy } from '@pkg/agent/app/ValueObjects/AgentTaskReopenPolicy';
import type { ProviderCliCacheJob, ProviderCliCacheJobInventory } from '@pkg/backend/ProviderCliCacheOwnership';

interface JobIndexCompletenessRow {
  jobId: string;
  payloadTaskCount: number;
  indexedTaskCount: number;
  indexedRowCount: number;
  nullStatusCount: number;
  firstTaskIndex: number | null;
  lastTaskIndex: number | null;
}

interface DurableTaskSnapshotRow {
  jobId: string;
  taskIndex: number;
  taskCount: number;
  snapshot: unknown;
}

interface DurableTaskSnapshot {
  taskIndex: number;
  providerCliSnapshot: unknown;
}

interface DurableJobBucket {
  taskCount: number;
  taskIndices: Set<number>;
  tasks: DurableTaskSnapshot[];
}

/**
 * Builds a bounded, exact snapshot of every job task still eligible to start
 * a container. A missing/duplicated task index, excessive inventory, query
 * timeout, or malformed row makes the whole source unavailable; it never
 * turns a partial page into an authoritative empty/smaller owner set. Call it
 * only from the ownership resolver while the exclusive cleanup lease is held.
 *
 * The repeatable-read snapshot is internally consistent but does not fence
 * external owner writers. Before cleanup is activated, every create, reopen,
 * or start path that can add an owner or change its CLI snapshot must join the
 * same shared admission fence (or an equivalent durable writer fence). Until
 * then, this read is not sufficient to authorize destructive cleanup.
 */
export class ProviderCliCacheDurableJobInventoryRepository {
  private static readonly MAX_JOBS = 5_000;
  private static readonly MAX_TASKS = 5_000;
  private static readonly QUERY_TIMEOUT_MS = 2_000;
  /**
   * A task (alias t, its job alias j) that can still start a container:
   * running/queued/parked, or completed/blocked with reopens left. $2 is
   * AgentTaskReopenPolicy.MAX_REOPENS. Completeness and orphan checks cover
   * only jobs with such a task, so terminal history cannot make the inventory
   * permanently non-authoritative.
   */
  private static readonly ELIGIBLE_TASK = `(t.task_status NOT IN ('error', 'stopped')
            AND (t.task_status NOT IN ('completed', 'blocked')
              OR COALESCE(CASE WHEN (j.tasks -> t.task_index ->> 'reopenCount') ~ '^[0-9]{1,9}$'
                THEN (j.tasks -> t.task_index ->> 'reopenCount')::integer END, 0) < $2))`;

  constructor(private readonly database: Pick<PostgresClient, 'transaction'>) {}

  async read(): Promise<ProviderCliCacheJobInventory> {
    try {
      return await this.database.transaction(async(client) => {
        // Every completeness and owner query shares one read-only snapshot; the
        // mode is set on BEGIN because SET TRANSACTION fails after any query.
        await client.query("SELECT set_config('statement_timeout', $1, true)", [`${ ProviderCliCacheDurableJobInventoryRepository.QUERY_TIMEOUT_MS }ms`]);

        const indexResult = await client.query(`SELECT j.job_id AS "jobId",
            jsonb_array_length(j.tasks)::integer AS "payloadTaskCount",
            COUNT(DISTINCT t.task_index)::integer AS "indexedTaskCount",
            COUNT(*) FILTER (WHERE t.job_id IS NOT NULL)::integer AS "indexedRowCount",
            COUNT(t.task_index) FILTER (WHERE t.task_status IS NULL)::integer AS "nullStatusCount",
            MIN(t.task_index)::integer AS "firstTaskIndex",
            MAX(t.task_index)::integer AS "lastTaskIndex"
          FROM agent_jobs j
          LEFT JOIN agent_job_tasks t ON t.job_id = j.job_id
          WHERE EXISTS (SELECT 1 FROM agent_job_tasks t
            WHERE t.job_id = j.job_id AND (t.task_status IS NULL OR ${ ProviderCliCacheDurableJobInventoryRepository.ELIGIBLE_TASK }))
          GROUP BY j.job_id, j.tasks
          ORDER BY j.job_id
          LIMIT $1`, [ProviderCliCacheDurableJobInventoryRepository.MAX_JOBS + 1, AgentTaskReopenPolicy.MAX_REOPENS]);
        const indexRows = indexResult.rows as JobIndexCompletenessRow[];
        if (indexRows.length > ProviderCliCacheDurableJobInventoryRepository.MAX_JOBS) return { authoritative: false };

        const payloadCounts = new Map<string, number>();
        for (const row of indexRows) {
          if (typeof row.jobId !== 'string' || !row.jobId || !Number.isSafeInteger(row.payloadTaskCount) || row.payloadTaskCount < 0
            || !Number.isSafeInteger(row.indexedTaskCount) || row.indexedTaskCount !== row.payloadTaskCount
            || !Number.isSafeInteger(row.indexedRowCount) || row.indexedRowCount !== row.indexedTaskCount
            || row.nullStatusCount !== 0
            || payloadCounts.has(row.jobId)) return { authoritative: false };
          if (row.payloadTaskCount === 0) {
            if (row.firstTaskIndex !== null || row.lastTaskIndex !== null) return { authoritative: false };
          } else if (row.firstTaskIndex !== 0 || row.lastTaskIndex !== row.payloadTaskCount - 1) {
            return { authoritative: false };
          }
          payloadCounts.set(row.jobId, row.payloadTaskCount);
        }

        const orphanResult = await client.query(`SELECT t.job_id
          FROM agent_job_tasks t
          LEFT JOIN agent_jobs j ON j.job_id = t.job_id
          WHERE j.job_id IS NULL
            AND (t.task_status IS NULL OR t.task_status NOT IN ('error', 'stopped', 'completed', 'blocked'))
          LIMIT 1`);
        if (orphanResult.rows.length > 0) return { authoritative: false };

        const taskResult = await client.query(`SELECT t.job_id AS "jobId",
            t.task_index AS "taskIndex",
            COUNT(*) OVER (PARTITION BY t.job_id)::integer AS "taskCount",
            j.tasks -> t.task_index -> 'providerCliSnapshot' AS snapshot
          FROM agent_job_tasks t
          JOIN agent_jobs j ON j.job_id = t.job_id
          WHERE ${ ProviderCliCacheDurableJobInventoryRepository.ELIGIBLE_TASK }
          ORDER BY t.job_id, t.task_index
          LIMIT $1`, [ProviderCliCacheDurableJobInventoryRepository.MAX_TASKS + 1, AgentTaskReopenPolicy.MAX_REOPENS]);
        const taskRows = taskResult.rows as DurableTaskSnapshotRow[];
        if (taskRows.length > ProviderCliCacheDurableJobInventoryRepository.MAX_TASKS) return { authoritative: false };

        const jobs = this.groupCompleteTaskRows(taskRows, payloadCounts);
        if (!jobs) return { authoritative: false };
        return { authoritative: true, jobs };
      }, { isolation: 'REPEATABLE READ', readOnly: true });
    } catch {
      return { authoritative: false };
    }
  }

  private groupCompleteTaskRows(
    rows: readonly DurableTaskSnapshotRow[],
    payloadCounts: ReadonlyMap<string, number>,
  ): ProviderCliCacheJob[] | undefined {
    const buckets = new Map<string, DurableJobBucket>();
    for (const row of rows) {
      const payloadTaskCount = payloadCounts.get(row.jobId);
      if (typeof row.jobId !== 'string' || !row.jobId || payloadTaskCount === undefined
        || !Number.isSafeInteger(row.taskIndex) || row.taskIndex < 0 || row.taskIndex >= payloadTaskCount
        || !Number.isSafeInteger(row.taskCount) || row.taskCount < 1 || row.taskCount > ProviderCliCacheDurableJobInventoryRepository.MAX_TASKS) {
        return undefined;
      }
      let bucket = buckets.get(row.jobId);
      if (!bucket) {
        bucket = { taskCount: row.taskCount, taskIndices: new Set<number>(), tasks: [] };
        buckets.set(row.jobId, bucket);
      }
      if (bucket.taskCount !== row.taskCount || bucket.taskIndices.has(row.taskIndex)) return undefined;
      bucket.taskIndices.add(row.taskIndex);
      bucket.tasks.push({ taskIndex: row.taskIndex, providerCliSnapshot: row.snapshot });
    }

    const jobs: ProviderCliCacheJob[] = [];
    const sortedJobIds = [...buckets.keys()].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    for (const jobId of sortedJobIds) {
      const bucket = buckets.get(jobId)!;
      if (bucket.tasks.length !== bucket.taskCount || bucket.taskIndices.size !== bucket.taskCount) return undefined;
      bucket.tasks.sort((left, right) => left.taskIndex - right.taskIndex);
      // Preserve exact source identity for adapters/diagnostics without changing
      // the public ownership contract consumed by ProviderCliCacheOwnerResolver.
      const job: ProviderCliCacheJob & { jobId: string } = { jobId, taskCount: bucket.taskCount, tasks: bucket.tasks };
      jobs.push(job);
    }
    return jobs;
  }
}
