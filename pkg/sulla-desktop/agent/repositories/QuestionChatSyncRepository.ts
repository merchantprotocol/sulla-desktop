// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import type { DecisionQueryClient } from './DecisionAnswerRepository';

export interface SettleQuestionInChatParams {
  id:                 string;
  conversationId:     string;
  answers:            NonNullable<DecisionRecord['answers']>;
  settledAt:          number;
  payloadPatch:       Record<string, unknown>;
  note?:              string;
  routeHistoryEntry?: DecisionRouteHistoryEntry;
}

export interface QuestionChatSyncStore {
  hasHumanReplyAfter(threadId: string, afterMs: number): Promise<boolean>;
  settleQuestionInChat(params: SettleQuestionInChatParams): Promise<DecisionRecord | undefined>;
  findOpenPlainQuestionsBefore(conversationId: string, beforeCreatedAt: number, excludeId: string): Promise<DecisionRecord[]>;
}

/**
 * Verifies real human chat replies and atomically settles plain question cards
 * answered in chat without writing duplicate inbox or transcript rows.
 */
export class QuestionChatSyncRepository implements QuestionChatSyncStore {
  constructor(private readonly client: DecisionQueryClient) {}

  async hasHumanReplyAfter(threadId: string, afterMs: number): Promise<boolean> {
    if (!threadId || !Number.isFinite(afterMs)) return false;
    const rows = await this.client.query<{ matched: number }>(`
      SELECT 1 AS matched
      FROM conversation_messages m
      JOIN conversation_history ch ON ch.id = m.conversation_id
      WHERE (ch.id = $1 OR ch.thread_id = $1)
        AND ch.deleted_at IS NULL
        AND m.role = 'user'
        AND m.deleted_at IS NULL
        AND (m.kind IS NULL OR m.kind = 'user')
        AND COALESCE(
              CASE
                WHEN (m.payload->>'createdAt') ~ '^[0-9]+$' THEN (m.payload->>'createdAt')::bigint
                ELSE NULL
              END,
              (EXTRACT(EPOCH FROM m.created_at) * 1000)::bigint
            ) > $2::bigint
        AND m.id NOT LIKE '%:user_decision-answer:%'
        AND m.id NOT LIKE 'user_decision-answer:%'
        AND m.id NOT LIKE '%decision-answer%'
        AND COALESCE(m.payload->>'id', '') NOT LIKE '%decision-answer%'
        AND COALESCE(m.source, '') NOT IN ('decision_follow_up', 'subconscious', 'subconscious_context', 'heartbeat', 'system')
        AND COALESCE(m.meta->>'source', '') NOT IN ('decision_follow_up', 'subconscious', 'subconscious_context', 'heartbeat', 'system')
        AND COALESCE(m.meta->>'inputSource', '') <> 'system'
        AND COALESCE(m.meta->>'_synthetic', 'false') <> 'true'
        AND COALESCE(m.meta->>'kind', '') <> 'tool_result'
        AND COALESCE(m.payload->>'source', '') NOT IN ('decision_follow_up', 'subconscious', 'subconscious_context', 'heartbeat', 'system')
        AND COALESCE(m.payload#>>'{metadata,source}', '') NOT IN ('decision_follow_up', 'subconscious', 'subconscious_context', 'heartbeat', 'system')
        AND COALESCE(m.payload#>>'{metadata,inputSource}', '') <> 'system'
        AND COALESCE(m.payload#>>'{metadata,_synthetic}', 'false') <> 'true'
        AND COALESCE(m.payload#>>'{metadata,kind}', '') <> 'tool_result'
        AND NULLIF(COALESCE(m.payload->>'decisionFollowUpId', ''), '') IS NULL
      LIMIT 1
    `, [threadId, Math.trunc(afterMs)]);
    return rows.length > 0;
  }

  async settleQuestionInChat(params: SettleQuestionInChatParams): Promise<DecisionRecord | undefined> {
    const historyJson = JSON.stringify(params.routeHistoryEntry ? [params.routeHistoryEntry] : []);
    const rows = await this.client.query<{ record: DecisionRecord }>(`
      UPDATE human_decisions
      SET status = 'answered',
          record = (
            record
            || jsonb_build_object(
                 'status', 'answered',
                 'attention', 'answered',
                 'answerDelivery', 'delivered',
                 'answeredBy', '{"kind":"human","via":"chat"}'::jsonb,
                 'settledAt', $4::bigint,
                 'answers', $3::jsonb,
                 'payload', COALESCE(record->'payload', '{}'::jsonb) || $5::jsonb
               )
            || CASE WHEN $6::text IS NOT NULL THEN jsonb_build_object('note', $6::text) ELSE '{}'::jsonb END
            || CASE WHEN record ? 'route' THEN jsonb_build_object(
                 'route',
                 COALESCE(record->'route', '{}'::jsonb) || jsonb_build_object(
                   'history',
                   COALESCE(record#>'{route,history}', '[]'::jsonb) || $7::jsonb
                 )
               ) ELSE '{}'::jsonb END
          ),
          updated_at = NOW()
      WHERE id = $1
        AND record->>'kind' = 'question'
        AND record->>'conversationId' = $2
        AND status IN ('pending', 'deferred')
        AND COALESCE(record->>'attention', 'active') NOT IN ('answered', 'dismissed')
        AND COALESCE(record->>'expiredReason', '') <> 'asker_ended'
        AND COALESCE(record#>>'{payload,task}', 'false') <> 'true'
        AND NULLIF(COALESCE(record#>>'{payload,filesPublishRequestId}', ''), '') IS NULL
        AND NOT (COALESCE(record->'payload', '{}'::jsonb) ? 'publishBatch')
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(record->'questions', '[]'::jsonb)) q
          WHERE COALESCE(q->>'task', 'false') = 'true'
        )
      RETURNING record
    `, [
      params.id,
      params.conversationId,
      JSON.stringify(params.answers),
      Math.trunc(params.settledAt),
      JSON.stringify(params.payloadPatch),
      params.note ?? null,
      historyJson,
    ]);
    return rows[0]?.record;
  }

  async findOpenPlainQuestionsBefore(
    conversationId: string,
    beforeCreatedAt: number,
    excludeId: string,
  ): Promise<DecisionRecord[]> {
    if (!conversationId || !Number.isFinite(beforeCreatedAt)) return [];
    const rows = await this.client.query<{ record: DecisionRecord }>(`
      SELECT record
      FROM human_decisions
      WHERE record->>'kind' = 'question'
        AND record->>'conversationId' = $1
        AND id <> $3
        AND (record->>'createdAt')::bigint < $2::bigint
        AND status IN ('pending', 'deferred')
        AND COALESCE(record->>'attention', 'active') NOT IN ('answered', 'dismissed')
        AND COALESCE(record->>'expiredReason', '') <> 'asker_ended'
        AND COALESCE(record#>>'{payload,task}', 'false') <> 'true'
        AND NULLIF(COALESCE(record#>>'{payload,filesPublishRequestId}', ''), '') IS NULL
        AND NOT (COALESCE(record->'payload', '{}'::jsonb) ? 'publishBatch')
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(COALESCE(record->'questions', '[]'::jsonb)) q
          WHERE COALESCE(q->>'task', 'false') = 'true'
        )
      ORDER BY (record->>'createdAt')::bigint ASC, id ASC
    `, [conversationId, Math.trunc(beforeCreatedAt), excludeId]);
    return rows.map(row => row.record);
  }
}
