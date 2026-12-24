// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Connection } from '@sulla/foundation';

/** The per-turn usage events the ledger backfill reads from retained transcripts. */
export type TranscriptUsageEventType = 'turn.completed' | 'result';

export interface TranscriptUsageEvent {
  id: string;
  threadId: string;
  ts: Date;
  provider: string | null;
  model: string | null;
  eventModel: string | null;
  modelUsageKey: string | null;
  cliSessionId: string | null;
  jobId: string | null;
  taskIndex: number | null;
  agentId: string | null;
  type: TranscriptUsageEventType;
  resultUuid: string | null;
  usage: Record<string, unknown> | null;
}

/**
 * Read-only access to the two places old usage lives: the retired settings-blob ledger
 * (`sulla_settings` usage keys) and per-turn CLI usage inside `agent_transcript_messages`.
 * Every transcript query repeats the predicate of the partial index
 * `idx_agent_transcript_cli_usage` (migration 0203) so it stays an index scan.
 */
export class ProviderUsageBackfillSourceRepository {
  private static readonly usagePredicate = `
    event_type = 'cli_event'
    AND (
      ((raw_event -> 'event') ->> 'type') IN ('result', 'turn.completed')
      OR (
        ((raw_event -> 'event') ->> 'type') = 'system'
        AND ((raw_event -> 'event') ->> 'subtype') = 'init'
      )
    )`;

  constructor(private readonly connection: Connection) {}

  /** Raw JSON text of a retired settings-blob usage key, or null when absent. */
  async legacyBlob(settingKey: string): Promise<string | null> {
    const row = await this.connection.first<{ value: string | null }>(
      'SELECT value FROM sulla_settings WHERE property = $1 LIMIT 1',
      [settingKey],
    );
    return row?.value ?? null;
  }

  /** Earliest retained usage event of a type for a provider, or null when none is retained. */
  async earliestUsageEvent(provider: string, type: TranscriptUsageEventType, since: Date): Promise<Date | null> {
    const row = await this.connection.first<{ ts: string | Date | null }>(
      `SELECT MIN(COALESCE(event_at, ingested_at)) AS ts
         FROM agent_transcript_messages
        WHERE ${ ProviderUsageBackfillSourceRepository.usagePredicate }
          AND ((raw_event -> 'event') ->> 'type') = $2
          AND provider = $1
          AND COALESCE(event_at, ingested_at) >= $3`,
      [provider, type, since.toISOString()],
    );
    return row?.ts ? new Date(row.ts) : null;
  }

  /**
   * The next page of thread ids that carry retained usage events, ascending and strictly
   * after `afterThreadId` (keyset paging, so a resumed import continues where it stopped).
   */
  async usageThreadIds(since: Date, afterThreadId: string | null, limit: number): Promise<string[]> {
    const rows = await this.connection.select<{ thread_id: string }>(
      `SELECT DISTINCT thread_id
         FROM agent_transcript_messages
        WHERE ${ ProviderUsageBackfillSourceRepository.usagePredicate }
          AND COALESCE(event_at, ingested_at) >= $1
          AND ($2::text IS NULL OR thread_id > $2::text)
        ORDER BY thread_id
        LIMIT $3`,
      [since.toISOString(), afterThreadId, Math.max(1, Math.floor(limit))],
    );
    return rows.map(row => row.thread_id);
  }

  /**
   * Usage events (Codex `turn.completed`, Claude `result`) for a bounded batch of threads,
   * ordered so cumulative Codex counters can be diffed per (thread, cli session).
   */
  async usageEvents(threadIds: readonly string[], since: Date): Promise<TranscriptUsageEvent[]> {
    if (threadIds.length === 0) return [];
    const placeholders = threadIds.map((_, index) => `$${ index + 2 }`).join(', ');
    const rows = await this.connection.select<{
      id: string;
      thread_id: string;
      ts: string | Date;
      provider: string | null;
      model: string | null;
      event_model: string | null;
      model_usage_key: string | null;
      cli_session_id: string | null;
      job_id: string | null;
      task_index: string | number | null;
      agent_id: string | null;
      type: string;
      result_uuid: string | null;
      usage: unknown;
    }>(
      `SELECT id::text AS id,
              thread_id,
              COALESCE(event_at, ingested_at) AS ts,
              NULLIF(btrim(provider), '') AS provider,
              NULLIF(btrim(model), '') AS model,
              NULLIF(btrim(raw_event -> 'event' ->> 'model'), '') AS event_model,
              CASE WHEN jsonb_typeof(raw_event -> 'event' -> 'modelUsage') = 'object'
                   THEN (SELECT key FROM jsonb_object_keys(raw_event -> 'event' -> 'modelUsage') AS key LIMIT 1)
              END AS model_usage_key,
              COALESCE(NULLIF(btrim(raw_event ->> 'cli_session_id'), ''),
                       NULLIF(btrim(raw_event -> 'event' ->> 'session_id'), '')) AS cli_session_id,
              COALESCE(job_id, NULLIF(btrim(raw_event ->> 'job_id'), '')) AS job_id,
              COALESCE(task_index, CASE WHEN (raw_event ->> 'task_index') ~ '^[0-9]{1,9}$'
                                        THEN (raw_event ->> 'task_index')::int END) AS task_index,
              COALESCE(NULLIF(btrim(agent_id), ''), NULLIF(btrim(raw_event ->> 'agent_id'), '')) AS agent_id,
              (raw_event -> 'event') ->> 'type' AS type,
              NULLIF(btrim(raw_event -> 'event' ->> 'uuid'), '') AS result_uuid,
              raw_event -> 'event' -> 'usage' AS usage
         FROM agent_transcript_messages
        WHERE ${ ProviderUsageBackfillSourceRepository.usagePredicate }
          AND ((raw_event -> 'event') ->> 'type') IN ('result', 'turn.completed')
          AND thread_id IN (${ placeholders })
          AND COALESCE(event_at, ingested_at) >= $1
        ORDER BY thread_id, COALESCE(event_at, ingested_at), id`,
      [since.toISOString(), ...threadIds],
    );
    return rows.map(row => ({
      id: row.id,
      threadId: row.thread_id,
      ts: new Date(row.ts),
      provider: row.provider,
      model: row.model,
      eventModel: row.event_model,
      modelUsageKey: row.model_usage_key,
      cliSessionId: row.cli_session_id,
      jobId: row.job_id,
      taskIndex: row.task_index === null || row.task_index === undefined ? null : Number(row.task_index),
      agentId: row.agent_id,
      type: row.type === 'result' ? 'result' : 'turn.completed',
      resultUuid: row.result_uuid,
      usage: this.record(row.usage),
    }));
  }

  private record(value: unknown): Record<string, unknown> | null {
    const parsed = typeof value === 'string' ? this.json(value) : value;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  }

  private json(value: string): unknown {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
}
