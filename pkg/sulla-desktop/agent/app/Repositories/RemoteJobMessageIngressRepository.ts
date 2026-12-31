// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresClient } from '../../database/PostgresClient';
import { postgresClient } from '../../database/PostgresClient';

export interface RemoteJobMessageRecord {
  id: string;
  jobId: string;
  taskIndex: number;
  message: string;
  messageKind: 'orchestrator';
  createdAt: number;
  deliveredAt?: number;
}

export interface RemoteJobMessageStore {
  insertOrGet(input: { messageId: string; jobId: string; taskIndex: number; text: string }): Promise<RemoteJobMessageRecord | undefined>;
}

interface RemoteJobMessageRow {
  id: string;
  job_id: string;
  task_index: number | string;
  message: string;
  message_kind: string;
  created_at: string | Date;
  delivered_at?: string | Date | null;
}

/** Persists remote ids into the same queue the local send_job_message path consumes. */
export class RemoteJobMessageIngressRepository implements RemoteJobMessageStore {
  constructor(private readonly client: Pick<PostgresClient, 'query'> = postgresClient) {}

  async insertOrGet(input: { messageId: string; jobId: string; taskIndex: number; text: string }): Promise<RemoteJobMessageRecord | undefined> {
    const inserted = await this.client.query<RemoteJobMessageRow>(
      `INSERT INTO agent_job_messages (id, job_id, task_index, message, message_kind)
       VALUES ($1, $2, $3, $4, 'orchestrator')
       ON CONFLICT (id) DO NOTHING
       RETURNING id, job_id, task_index, message, message_kind, created_at, delivered_at`,
      [input.messageId, input.jobId, input.taskIndex, input.text],
    );
    const rows = inserted.length ? inserted : await this.client.query<RemoteJobMessageRow>(
      `SELECT id, job_id, task_index, message, message_kind, created_at, delivered_at
         FROM agent_job_messages
        WHERE id = $1`,
      [input.messageId],
    );
    const row = rows[0];
    if (!row) return undefined;
    if (row.job_id !== input.jobId || Number(row.task_index) !== input.taskIndex || row.message !== input.text || row.message_kind !== 'orchestrator') {
      throw new Error('Remote job message id conflicts with a different stored message.');
    }
    return {
      id: row.id,
      jobId: row.job_id,
      taskIndex: Number(row.task_index),
      message: row.message,
      messageKind: 'orchestrator',
      createdAt: new Date(row.created_at).getTime(),
      ...(row.delivered_at ? { deliveredAt: new Date(row.delivered_at).getTime() } : {}),
    };
  }
}
