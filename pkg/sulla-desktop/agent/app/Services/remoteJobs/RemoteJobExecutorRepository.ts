// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '../../../database/PostgresClient';
import { postgresClient } from '../../../database/PostgresClient';

/** Executor-specific idempotency queries over the durable job and inbound-envelope stores. */
export class RemoteJobExecutorRepository {
  constructor(private readonly client: Pick<PostgresClient, 'query'> = postgresClient) {}

  async executorPeerDeviceIds(): Promise<string[]> {
    const rows = await this.client.query<{ peer_device_id: string }>(`
      SELECT DISTINCT peer_device_id FROM agent_job_remote_links WHERE role = 'executor' ORDER BY peer_device_id
    `);
    return rows.map(row => row.peer_device_id);
  }

  async pendingExecutorTasks(): Promise<Array<{ jobId: string; taskIndex: number; peerDeviceId: string; requestId: string; parentThreadId: string }>> {
    const rows = await this.client.query<{ local_job_id: string; local_task_index: number; peer_device_id: string; request_id: string; parent_thread_id: string }>(`
      SELECT link.local_job_id, link.local_task_index, link.peer_device_id, link.request_id, link.parent_thread_id
        FROM agent_job_remote_links link
        JOIN agent_jobs job ON job.job_id = link.local_job_id
       WHERE link.role = 'executor'
         AND job.parent_channel = 'remote'
         AND (job.tasks -> link.local_task_index)->>'status' = 'queued'
         AND NOT EXISTS (
           SELECT 1 FROM remote_job_inbox stop
            WHERE stop.peer_device_id = link.peer_device_id
              AND stop.peer_epoch = link.peer_epoch
              AND stop.type = 'job.stop'
              AND stop.body->>'requestId' = link.request_id
              AND (stop.body->>'parentDeviceId' IS NULL OR stop.body->>'parentDeviceId' = link.peer_device_id)
         )
       ORDER BY link.created_at, link.local_job_id, link.local_task_index
    `);
    return rows.map(row => ({
      jobId: row.local_job_id,
      taskIndex: Number(row.local_task_index),
      peerDeviceId: row.peer_device_id,
      requestId: row.request_id,
      parentThreadId: row.parent_thread_id,
    }));
  }

  async findJobForRequestFromPeer(peerDeviceId: string, requestId: string): Promise<{ jobId: string; parentThreadId: string } | undefined> {
    const inputProducerId = `remote-job-spawn:${ requestId }`;
    const rows = await this.client.query<{ job_id: string; parent_thread_id: string }>(`
      SELECT job_id, parent_thread_id FROM agent_jobs
       WHERE parent_channel = 'remote' AND parent_thread_id LIKE $1
         AND tasks @> $2::jsonb
       ORDER BY created_at DESC
       LIMIT 1
    `, [`remote-parent:${ peerDeviceId }:%`, JSON.stringify([{ inputProducerId }])]);
    return rows[0] ? { jobId: rows[0].job_id, parentThreadId: rows[0].parent_thread_id } : undefined;
  }

  async hasStopTombstone(peerDeviceId: string, requestId: string, peerEpoch: string): Promise<boolean> {
    const rows = await this.client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM remote_job_inbox
         WHERE peer_device_id = $1 AND peer_epoch = $3 AND type = 'job.stop' AND body->>'requestId' = $2
           AND (body->>'parentDeviceId' IS NULL OR body->>'parentDeviceId' = peer_device_id)
      ) AS present
    `, [peerDeviceId, requestId, peerEpoch]);
    return Boolean(rows[0]?.present);
  }

  async findJobIdForRequest(parentThreadId: string, requestId: string): Promise<string | undefined> {
    const inputProducerId = `remote-job-spawn:${ requestId }`;
    const rows = await this.client.query<{ job_id: string }>(`
      SELECT job_id FROM agent_jobs
       WHERE parent_channel = 'remote' AND parent_thread_id = $1
         AND tasks @> $2::jsonb
       ORDER BY created_at DESC
       LIMIT 1
    `, [parentThreadId, JSON.stringify([{ inputProducerId }])]);
    return rows[0]?.job_id;
  }
}

export type RemoteJobExecutorRepositoryPort = Pick<RemoteJobExecutorRepository,
  'executorPeerDeviceIds' | 'pendingExecutorTasks' | 'findJobForRequestFromPeer' | 'hasStopTombstone' | 'findJobIdForRequest'>;
