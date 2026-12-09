// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

import { postgresClient, type PostgresClient } from '../PostgresClient';

export interface AgentTranscriptCursor {
  thread_id: string;
  log_file: string;
  file_identity: string;
  byte_offset: number;
  skipped_wallet: number;
  last_error: string | null;
}

export interface AgentTranscriptMessageInput {
  thread_id: string;
  source_offset: number;
  line_sha256: string;
  event_at: string | null;
  event_type: string | null;
  role: string | null;
  job_id: string | null;
  task_index: number | null;
  agent_id: string | null;
  model: string | null;
  provider: string | null;
  raw_event: unknown;
}

export interface AgentTranscriptJobTask {
  job_id: string;
  task_index: number;
  agent_id: string | null;
}

export interface AgentTranscriptRepositoryPort {
  getCursor(threadId: string): Promise<AgentTranscriptCursor | null>;
  getJobTask(threadId: string): Promise<AgentTranscriptJobTask | null>;
  getLatestAgentId(threadId: string): Promise<string | null>;
  appendBatch(input: {
    threadId: string;
    logFile: string;
    fileIdentity: string;
    nextOffset: number;
    forceReset: boolean;
    skippedWallet: number;
    messages: AgentTranscriptMessageInput[];
  }): Promise<number>;
  recordError(threadId: string, error: unknown): Promise<void>;
  listByThreadId(threadId: string): Promise<Record<string, unknown>[]>;
  listByJobTask(jobId: string, taskIndex: number): Promise<Record<string, unknown>[]>;
}

export class AgentTranscriptRepository implements AgentTranscriptRepositoryPort {
  constructor(private readonly database: Pick<PostgresClient, 'query' | 'transaction'> = postgresClient) {}

  async getCursor(threadId: string): Promise<AgentTranscriptCursor | null> {
    const rows = await this.database.query<{
      thread_id: string; log_file: string; file_identity: string;
      byte_offset: string; skipped_wallet: string; last_error: string | null;
    }>(`SELECT thread_id, log_file, file_identity, byte_offset::text AS byte_offset,
               skipped_wallet::text AS skipped_wallet, last_error
        FROM agent_transcript_cursors WHERE thread_id = $1`, [threadId]);
    const row = rows[0];
    return row ? {
      ...row,
      byte_offset: Number(row.byte_offset),
      skipped_wallet: Number(row.skipped_wallet),
    } : null;
  }

  async getJobTask(threadId: string): Promise<AgentTranscriptJobTask | null> {
    const rows = await this.database.query<{
      job_id: string; task_index: number; agent_id: string | null;
    }>(`SELECT job_id, task_index, agent_id
        FROM agent_job_tasks WHERE thread_id = $1
        ORDER BY task_index LIMIT 1`, [threadId]);
    return rows[0] ?? null;
  }

  async getLatestAgentId(threadId: string): Promise<string | null> {
    const rows = await this.database.query<{ agent_id: string }>(`
      SELECT agent_id FROM agent_transcript_messages
      WHERE thread_id = $1 AND agent_id IS NOT NULL
      ORDER BY source_offset DESC LIMIT 1
    `, [threadId]);
    return rows[0]?.agent_id ?? null;
  }

  async appendBatch(input: {
    threadId: string;
    logFile: string;
    fileIdentity: string;
    nextOffset: number;
    forceReset: boolean;
    skippedWallet: number;
    messages: AgentTranscriptMessageInput[];
  }): Promise<number> {
    return this.database.transaction(async(client: PoolClient) => {
      let inserted = 0;
      for (const message of input.messages) {
        const rows = await client.query<{ id: string }>(`
          INSERT INTO agent_transcript_messages (
            thread_id, source_offset, line_sha256, event_at, event_type, role,
            job_id, task_index, agent_id, model, provider, raw_event
          ) VALUES ($1,$2,$3,$4::timestamptz,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
          ON CONFLICT (thread_id, source_offset) DO NOTHING
          RETURNING id
        `, [
          message.thread_id, message.source_offset, message.line_sha256, message.event_at,
          message.event_type, message.role, message.job_id, message.task_index,
          message.agent_id, message.model, message.provider, JSON.stringify(message.raw_event),
        ]);
        inserted += rows.rowCount ?? rows.rows.length;
      }

      await client.query(`
        INSERT INTO agent_transcript_cursors (
          thread_id, log_file, file_identity, byte_offset, skipped_wallet, updated_at, last_error
        ) VALUES ($1,$2,$3,$4,$5,now(),NULL)
        ON CONFLICT (thread_id) DO UPDATE SET
          log_file = EXCLUDED.log_file,
          byte_offset = CASE
            WHEN $6::boolean OR agent_transcript_cursors.file_identity IS DISTINCT FROM EXCLUDED.file_identity
              THEN EXCLUDED.byte_offset
            ELSE GREATEST(agent_transcript_cursors.byte_offset, EXCLUDED.byte_offset)
          END,
          file_identity = EXCLUDED.file_identity,
          skipped_wallet = agent_transcript_cursors.skipped_wallet + EXCLUDED.skipped_wallet,
          updated_at = now(),
          last_error = NULL
      `, [input.threadId, input.logFile, input.fileIdentity, input.nextOffset, input.skippedWallet, input.forceReset]);
      return inserted;
    });
  }

  async recordError(threadId: string, error: unknown): Promise<void> {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    await this.database.query(`
      UPDATE agent_transcript_cursors SET last_error = $2, updated_at = now()
      WHERE thread_id = $1
    `, [threadId, errorName]);
  }

  async listByThreadId(threadId: string): Promise<Record<string, unknown>[]> {
    return this.database.query(`
      SELECT id, thread_id, source_offset, line_sha256, event_at, event_type, role,
             job_id, task_index, agent_id, model, provider, raw_event, ingested_at
      FROM agent_transcript_messages WHERE thread_id = $1 ORDER BY source_offset
    `, [threadId]);
  }

  async listByJobTask(jobId: string, taskIndex: number): Promise<Record<string, unknown>[]> {
    return this.database.query(`
      SELECT id, thread_id, source_offset, line_sha256, event_at, event_type, role,
             job_id, task_index, agent_id, model, provider, raw_event, ingested_at
      FROM agent_transcript_messages
      WHERE job_id = $1 AND task_index = $2 ORDER BY source_offset
    `, [jobId, taskIndex]);
  }
}
