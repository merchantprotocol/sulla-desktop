// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionAskerJobId } from '../../shared/DecisionAskerJobId';

export type DecisionExpiryScope = { ids: readonly string[] } | { conversationId: string };

interface ExpiryQueryClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export class DecisionExpiryRepository {
  /** Task states whose asker can still read an answer; every other state (and a missing job row) has ended. */
  static readonly ALIVE_TASK_STATUSES = ['queued', 'running', 'parked'] as const;
  /** Worker channels observed on legacy inbox questions before asker attribution was stored. */
  static readonly LEGACY_WORKER_CHANNELS = ['codex-sol-worker', 'codex-luna-worker', 'test-implementer', 'ui-test-manager', 'coding-manager'] as const;
  /** Marker saved on rows this sweep expired because their asking task ended. */
  static readonly ASKER_ENDED = 'asker_ended';
  /** Marker saved on open questions this sweep expired because nobody answered them within STALE_QUESTION_MS. */
  static readonly STALE_QUESTION = 'stale_question';
  /** An unanswered question older than this is stale: whoever asked has moved on, so it leaves Decide as history.
   * Approvals never expire by age; they keep their own deadline and asker rules. */
  static readonly STALE_QUESTION_MS = 24 * 60 * 60 * 1000;

  constructor(private readonly client: ExpiryQueryClient) {}

  /** Persist expiry transitions and return the authoritative records to every subscribed consumer.
   * Scoped reads supply ranked IDs or a conversation whose ancestry has just been preserved.
   * The independent sweep omits the scope to recover all durable rows.
   *
   * Besides deadline and session expiry, an open item (inbox questions included) expires as
   * `expiredReason: 'asker_ended'` once its asking task has ended. The asker is the stored
   * payload.askerJobId/askerTaskIndex or requestedBy.{jobId,taskIndex}; synthetic `chat-*` ids
   * identify top-level chat lifecycles and are not delegated tasks. Rows without an asker id fall
   * back to the newest task whose thread is the item's conversation. Legacy inbox questions with
   * no surviving task row expire only when a durable worker signal remains: a spawn-agent thread,
   * a persisted parent-agent task in the route, or a known worker channel. Top-level questions and
   * Files publish approvals are not inferred as worker requests. Any open question (inbox questions
   * included) created more than STALE_QUESTION_MS ago expires as `expiredReason: 'stale_question'`,
   * so unanswered questions cannot pile up in Decide. Questions whose `payload.quotaWait.untilMs`
   * has elapsed also expire as `stale_question`, so obsolete wait cards leave Decide when their wait
   * window ends. One set-based statement.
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
    params.push(now - DecisionExpiryRepository.STALE_QUESTION_MS);
    const staleCutoff = `$${ params.length }`;
    const alive = DecisionExpiryRepository.ALIVE_TASK_STATUSES.map(status => `'${ status }'`).join(', ');
    const legacyWorkerChannels = DecisionExpiryRepository.LEGACY_WORKER_CHANNELS.map(channel => `'${ channel }'`).join(', ');
    const publishApproval = "(record->>'kind'='approval' AND (NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL))";
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH open_agent_rows AS MATERIALIZED (
        SELECT id, record->>'conversationId' AS conversation_id,
          COALESCE(NULLIF(record#>>'{payload,askerJobId}',''), NULLIF(record#>>'{requestedBy,jobId}','')) AS asker_job_id,
          COALESCE(NULLIF(record#>>'{payload,askerTaskIndex}',''), record#>>'{requestedBy,taskIndex}') AS asker_task_text,
          record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox' AND (
            record->>'conversationId' LIKE 'spawn-agent-%'
            OR record->>'channel' IN (${ legacyWorkerChannels })
            OR EXISTS (
              SELECT 1 FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(record#>'{route,chain}')='array' THEN record#>'{route,chain}' ELSE '[]'::jsonb END
              ) AS route_entry
              WHERE route_entry->>'kind'='agent'
                AND NULLIF(route_entry->>'jobId','') IS NOT NULL
                AND route_entry->>'taskIndex' ~ '^[0-9]{1,9}$'
            )
          ) AS has_orphan_worker_question
        FROM human_decisions
        WHERE status IN ('pending', 'deferred') ${ scoped } AND NOT ${ publishApproval }
      ), askers AS MATERIALIZED (
        SELECT id, conversation_id, asker_job_id, has_orphan_worker_question,
          CASE WHEN asker_task_text ~ '^[0-9]{1,9}$' THEN asker_task_text::integer END AS asker_task_index
        FROM open_agent_rows
      ), asker_ended AS MATERIALIZED (
        SELECT asker.id FROM askers asker
        WHERE CASE WHEN asker.asker_job_id LIKE '${ DecisionAskerJobId.TOP_LEVEL_CHAT_JOB_ID_PREFIX }%' THEN FALSE
          WHEN asker.asker_job_id IS NOT NULL THEN NOT EXISTS (
            SELECT 1 FROM agent_job_tasks task
            WHERE task.job_id = asker.asker_job_id
              AND (asker.asker_task_index IS NULL OR task.task_index = asker.asker_task_index)
              AND task.task_status IN (${ alive }))
          ELSE COALESCE((
            SELECT task.task_status NOT IN (${ alive }) FROM agent_job_tasks task JOIN agent_jobs job ON job.job_id = task.job_id
            WHERE task.thread_id = asker.conversation_id AND task.thread_id IS NOT NULL
            ORDER BY job.created_at DESC, task.task_index ASC LIMIT 1), asker.has_orphan_worker_question)
        END
      ), stale_questions AS MATERIALIZED (
        SELECT id FROM human_decisions
        WHERE status IN ('pending', 'deferred') ${ scoped } AND record->>'kind'='question'
          AND ((record->>'createdAt' ~ '^[0-9]{1,16}$' AND (record->>'createdAt')::bigint <= ${ staleCutoff }::bigint)
            OR (record#>>'{payload,quotaWait,untilMs}' ~ '^[0-9]{1,16}$'
              AND (record#>>'{payload,quotaWait,untilMs}')::bigint <= $2::bigint))
      )
      UPDATE human_decisions SET status = 'expired',
      -- An asker that ended leaves nothing to answer: drop attention so Decide lists and card delivery treat the row as history.
      record = jsonb_set(CASE WHEN id IN (SELECT id FROM asker_ended)
          THEN (record - 'attention') || jsonb_build_object('expiredReason', '${ DecisionExpiryRepository.ASKER_ENDED }'::text)
          WHEN id IN (SELECT id FROM stale_questions)
          THEN (record - 'attention') || jsonb_build_object('expiredReason', '${ DecisionExpiryRepository.STALE_QUESTION }'::text)
          WHEN record->>'kind'='question' AND NOT record ? 'attention' THEN record || '{"attention":"active"}'::jsonb
          ELSE record END, '{status}', '"expired"'), updated_at = NOW()
      WHERE status IN ('pending', 'deferred') ${ scoped }
        AND (id IN (SELECT id FROM asker_ended) OR id IN (SELECT id FROM stale_questions)
          OR (NOT (record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox')
            AND ((${ publishApproval } AND (record->>'expiresAt')::bigint <= $2)
              OR (NOT ${ publishApproval } AND (session_id <> $1 OR (record->>'expiresAt')::bigint <= $2)))))
      RETURNING record`, params);
    return rows.map(row => row.record);
  }
}
