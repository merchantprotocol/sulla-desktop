// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionRecord } from '@pkg/shared/decisions';

export type DecisionExpiryScope = { ids: readonly string[] } | { conversationId: string };

interface ExpiryQueryClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export class DecisionExpiryRepository {
  /** Task states whose asker can still read an answer; every other state (and a missing job row) has ended. */
  static readonly ALIVE_TASK_STATUSES = ['queued', 'running', 'parked'] as const;
  /** Marker saved on rows this sweep expired because their asking task ended. */
  static readonly ASKER_ENDED = 'asker_ended';
  /** Marker saved on inbox questions expired by the idle/age safety-net TTL. */
  static readonly STALE_TTL = 'stale_ttl';
  /** Age cutoff (7 days) after which an unanswered inbox question expires automatically. */
  static readonly INBOX_STALE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

  constructor(private readonly client: ExpiryQueryClient) {}

  /** Persist expiry transitions and return the authoritative records to every subscribed consumer.
   * Scoped reads supply ranked IDs or a conversation whose ancestry has just been preserved.
   * The independent sweep omits the scope to recover all durable rows.
   *
   * Besides deadline and session expiry, an open item (inbox questions included) expires as
   * `expiredReason: 'asker_ended'` once its asking task has ended. The asker is the stored
   * payload.askerJobId/askerTaskIndex or requestedBy.{jobId,taskIndex}; rows without either fall
   * back to the newest task whose thread is the item's conversation. A row with no asker at all
   * (top-level chat) and Files publish approvals are never expired by this rule. One set-based
   * statement: each open row costs one agent_job_tasks primary-key or thread-index probe.
   */
  async expireOpenDecisions(sessionId: string, now: number, scope?: DecisionExpiryScope): Promise<DecisionRecord[]> {
    if (scope && 'ids' in scope && scope.ids.length === 0) return [];
    const params: unknown[] = [sessionId, now];
    let scoped = '';
    if (scope && 'ids' in scope) {
      scoped = 'AND id = ANY($3::text[])';
      params.push(scope.ids);
    } else if (scope) {
      scoped = "AND (record->>'conversationId'=$3 OR COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $3)";
      params.push(scope.conversationId);
    }
    const alive = DecisionExpiryRepository.ALIVE_TASK_STATUSES.map(status => `'${ status }'`).join(', ');
    const publishApproval = "(record->>'kind'='approval' AND (NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL))";
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH open_agent_rows AS MATERIALIZED (
        SELECT id, record->>'conversationId' AS conversation_id,
          COALESCE(NULLIF(record#>>'{payload,askerJobId}',''), NULLIF(record#>>'{requestedBy,jobId}','')) AS asker_job_id,
          COALESCE(NULLIF(record#>>'{payload,askerTaskIndex}',''), record#>>'{requestedBy,taskIndex}') AS asker_task_text
        FROM human_decisions
        WHERE status IN ('pending', 'deferred') ${ scoped } AND NOT ${ publishApproval }
      ), askers AS MATERIALIZED (
        SELECT id, conversation_id, asker_job_id,
          CASE WHEN asker_task_text ~ '^[0-9]{1,9}$' THEN asker_task_text::integer END AS asker_task_index
        FROM open_agent_rows
      ), asker_ended AS MATERIALIZED (
        SELECT asker.id FROM askers asker
        WHERE CASE WHEN asker.asker_job_id IS NOT NULL THEN NOT EXISTS (
            SELECT 1 FROM agent_job_tasks task
            WHERE task.job_id = asker.asker_job_id
              AND (asker.asker_task_index IS NULL OR task.task_index = asker.asker_task_index)
              AND task.task_status IN (${ alive }))
          ELSE COALESCE((
            SELECT task.task_status NOT IN (${ alive }) FROM agent_job_tasks task JOIN agent_jobs job ON job.job_id = task.job_id
            WHERE task.thread_id = asker.conversation_id AND task.thread_id IS NOT NULL
            ORDER BY job.created_at DESC, task.task_index ASC LIMIT 1), FALSE)
        END
      ), stale_inbox AS MATERIALIZED (
        SELECT id FROM human_decisions
        WHERE status IN ('pending', 'deferred') ${ scoped }
          AND record->>'kind' = 'question'
          AND COALESCE(record#>>'{payload,answerRoute}', '') = 'inbox'
          AND (record->>'createdAt') ~ '^[0-9]{1,18}$'
          AND ($2::bigint - (record->>'createdAt')::bigint) >= ${ DecisionExpiryRepository.INBOX_STALE_TTL_MS }
      )
      UPDATE human_decisions SET status = 'expired',
      -- An asker that ended, an aged-out inbox question, or an expired approval leaves nothing to answer: drop attention so lists treat it as history.
      record = jsonb_set(CASE WHEN id IN (SELECT id FROM asker_ended)
          THEN (record - 'attention') || jsonb_build_object('expiredReason', '${ DecisionExpiryRepository.ASKER_ENDED }'::text)
          WHEN id IN (SELECT id FROM stale_inbox)
          THEN (record - 'attention') || jsonb_build_object('expiredReason', '${ DecisionExpiryRepository.STALE_TTL }'::text)
          WHEN record->>'kind'='approval' THEN record - 'attention'
          WHEN record->>'kind'='question' AND NOT record ? 'attention' THEN record || '{"attention":"active"}'::jsonb
          ELSE record END, '{status}', '"expired"'), updated_at = NOW()
      WHERE status IN ('pending', 'deferred') ${ scoped }
        AND (id IN (SELECT id FROM asker_ended)
          OR id IN (SELECT id FROM stale_inbox)
          OR (NOT (record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox')
            AND ((${ publishApproval } AND (record->>'expiresAt')::bigint <= $2)
              OR (NOT ${ publishApproval } AND (session_id <> $1 OR (record->>'expiresAt')::bigint <= $2)))))
      RETURNING record`, params);
    return rows.map(row => row.record);
  }
}
