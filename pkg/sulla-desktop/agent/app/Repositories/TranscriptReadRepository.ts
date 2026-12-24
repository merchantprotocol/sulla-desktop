// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../../database/PostgresClient';
import type { PromptSnapshotLookupKey } from '../../services/PromptSnapshotReferenceResolver';

export interface TranscriptReadRecord {
  id: string;
  thread_id: string;
  file_identity: string;
  source_offset: string;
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
  raw_line: string | null;
  raw_event_error: string | null;
  ingested_at: string;
}

export interface TranscriptReadRepositoryPort {
  readByThreadId(threadId: string, afterId: string, limit: number): Promise<TranscriptReadRecord[]>;
  readByJobTask(jobId: string, taskIndex: number, afterId: string, limit: number): Promise<TranscriptReadRecord[]>;
  readPromptSnapshots?(references: readonly PromptSnapshotLookupKey[]): Promise<TranscriptReadPromptSnapshot[]>;
}

export interface TranscriptReadPromptSnapshot {
  thread_id: string;
  raw_event: unknown;
}

/** Direct cursor reads are normally consistent within the 250 ms batch window (longer during outages or replay). */
export class TranscriptReadRepository implements TranscriptReadRepositoryPort {
  constructor(private readonly database: Pick<PostgresClient, 'query'> = postgresClient) {}

  readByThreadId(threadId: string, afterId: string, limit: number): Promise<TranscriptReadRecord[]> {
    return this.database.query<TranscriptReadRecord>(`
      SELECT id::text AS id, thread_id, file_identity, source_offset::text AS source_offset,
             line_sha256, event_at::text AS event_at, event_type, role, job_id, task_index,
             agent_id, model, provider, raw_event, raw_line, raw_event_error, ingested_at::text AS ingested_at
      FROM agent_transcript_messages
      WHERE thread_id = $1 AND id > $2::bigint
        AND NOT (event_type = 'prompt_snapshot' AND raw_event->>'snapshotSource' = 'cli_event_prompt')
      ORDER BY id ASC
      LIMIT $3::bigint
    `, [threadId, afterId, limit]);
  }

  readByJobTask(jobId: string, taskIndex: number, afterId: string, limit: number): Promise<TranscriptReadRecord[]> {
    return this.database.query<TranscriptReadRecord>(`
      SELECT id::text AS id, thread_id, file_identity, source_offset::text AS source_offset,
             line_sha256, event_at::text AS event_at, event_type, role, job_id, task_index,
             agent_id, model, provider, raw_event, raw_line, raw_event_error, ingested_at::text AS ingested_at
      FROM agent_transcript_messages
      WHERE job_id = $1 AND task_index = $2 AND id > $3::bigint
        AND NOT (event_type = 'prompt_snapshot' AND raw_event->>'snapshotSource' = 'cli_event_prompt')
      ORDER BY id ASC
      LIMIT $4::bigint
    `, [jobId, taskIndex, afterId, limit]);
  }

  readPromptSnapshots(references: readonly PromptSnapshotLookupKey[]): Promise<TranscriptReadPromptSnapshot[]> {
    const threadIds = [...new Set(references.map(reference => reference.threadId))];
    const snapshotIds = [...new Set(references.map(reference => reference.snapshotId))];
    if (threadIds.length === 0 || snapshotIds.length === 0) return Promise.resolve([]);
    return this.database.query<TranscriptReadPromptSnapshot>(`
      SELECT thread_id, raw_event
      FROM agent_transcript_messages
      WHERE event_type = 'prompt_snapshot'
        AND raw_event->>'snapshotSource' = 'cli_event_prompt'
        AND thread_id = ANY($1::text[])
        AND raw_event->>'snapshotId' = ANY($2::text[])
    `, [threadIds, snapshotIds]);
  }
}
