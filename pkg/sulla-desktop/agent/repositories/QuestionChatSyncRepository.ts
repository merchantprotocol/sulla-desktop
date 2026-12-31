// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';
import { DecisionAskerJobId } from '../../shared/DecisionAskerJobId';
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
  private static readonly ELIGIBLE_PLAIN_QUESTION_PREDICATES = `
    record->>'kind' = 'question'
    AND record#>>'{payload,answerRoute}' = 'inbox'
    AND (
      record#>>'{payload,askedVia}' = 'ask_user_question'
      OR (COALESCE(record->'payload', '{}'::jsonb) - 'answerRoute') = '{}'::jsonb
    )
    AND status IN ('pending', 'deferred')
    AND COALESCE(record->>'attention', 'active') NOT IN ('answered', 'dismissed')
    AND COALESCE(record->>'expiredReason', '') <> 'asker_ended'
    AND NOT (record ? 'supersededBy')
    AND COALESCE(record#>>'{payload,lateAnswerDelivered}', 'false') <> 'true'
    AND COALESCE(record#>>'{payload,task}', 'false') <> 'true'
    AND NULLIF(COALESCE(record#>>'{payload,filesPublishRequestId}', ''), '') IS NULL
    AND NOT (COALESCE(record->'payload', '{}'::jsonb) ? 'publishBatch')
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(record->'questions', '[]'::jsonb)) q
      WHERE COALESCE(q->>'task', 'false') = 'true'
    )
    AND (NULLIF(COALESCE(record#>>'{payload,askerJobId}', ''), '') IS NULL
      OR record#>>'{payload,askerJobId}' LIKE '${ DecisionAskerJobId.TOP_LEVEL_CHAT_JOB_ID_PREFIX }%')
    AND (NULLIF(COALESCE(record#>>'{requestedBy,jobId}', ''), '') IS NULL
      OR record#>>'{requestedBy,jobId}' LIKE '${ DecisionAskerJobId.TOP_LEVEL_CHAT_JOB_ID_PREFIX }%')
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_array_elements(COALESCE(record#>'{route,chain}', '[]'::jsonb)) entry
      WHERE entry->>'kind' = 'agent'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM agent_job_tasks t
      WHERE t.thread_id = record->>'conversationId'
    )
  `;

  constructor(private readonly client: DecisionQueryClient) {}

  /**
   * The asker thread's transcript header: the backend-keyed row, or a live
   * Desktop chat tab explicitly linked to it through
   * `thread_state.thread.backendThreadId` (the renderer persists a tab's turns
   * under its own `tab_…`/`t_…` ids, never under the backend thread id).
   */
  private static readonly ASKER_THREAD_HEADER_PREDICATE = `
    (
      ch.id = $1 OR ch.thread_id = $1
      OR (
        ch.type = 'chat'
        AND ch.source IS DISTINCT FROM 'thread-placeholder'
        AND ch.thread_state->'thread'->>'backendThreadId' = $1
      )
    )
  `;

  /**
   * A paired phone's turn relayed straight into this Desktop thread. The relay
   * commits it through acceptRelayUserTurn as the acceptance receipt under the
   * phone's own persisted message id (role='user', status='sent',
   * routed_to='desktop'). Every other user-role row the logger mirror writes
   * into claude_messages (keyboard sends, inbox/system inputs, decision
   * answers) uses the derived `msg_<32 hex>` id from deriveMessageId, so a
   * non-derived id on a `thread_…` conversation is the phone's human turn.
   */
  private static readonly MOBILE_RELAY_HUMAN_TURN_PREDICATE = `
    r.conversation_id = $1
    AND r.role = 'user'
    AND r.status = 'sent'
    AND r.routed_to = 'desktop'
    AND r.deleted_at IS NULL
    AND r.id !~ '^msg_[0-9a-f]{32}$'
    AND ROUND((EXTRACT(EPOCH FROM r.created_at) * 1000)::numeric)::bigint > $2::bigint
  `;

  async hasHumanReplyAfter(threadId: string, afterMs: number): Promise<boolean> {
    if (!threadId || !Number.isFinite(afterMs)) return false;
    // Real writers of role='user' rows in conversation_messages:
    //  1. Renderer ConversationThreadStore.threadStateToRows (<conv>:user_<sendId>, meta='{}', source=NULL)
    //  2. DecisionAnswerRepository (<conv>:user_decision-answer:<id>, payload.id='user_decision-answer:<id>')
    //  3. MessageDispatcher decision_follow_up rows (...decision-follow-up...)
    //  4. Delegated agent-tab hydration (PersonaAdapter.acknowledgeAndHydrateAgentTab writes task briefs
    //     and orchestrator messages as ordinary role='user', kind='user' rows in delegated threads)
    // Exclude decision-answer/decision-follow-up synthetic ids AND delegated agent-job threads
    // (present in agent_job_tasks) so only genuine human replies match.
    // A human answer sent from the paired phone never reaches conversation_messages for the
    // backend thread; it is matched through its relay acceptance receipt in claude_messages.
    const rows = await this.client.query<{ matched: number }>(`
      SELECT 1 AS matched
      WHERE NOT EXISTS (SELECT 1 FROM agent_job_tasks t WHERE t.thread_id = $1)
        AND (
          EXISTS (
            SELECT 1
            FROM conversation_messages m
            JOIN conversation_history ch ON ch.id = m.conversation_id
            WHERE ${ QuestionChatSyncRepository.ASKER_THREAD_HEADER_PREDICATE }
              AND ch.deleted_at IS NULL
              AND m.role = 'user'
              AND m.deleted_at IS NULL
              AND (m.kind IS NULL OR m.kind = 'user')
              AND LEAST(
                    ROUND((EXTRACT(EPOCH FROM m.created_at) * 1000)::numeric)::bigint,
                    CASE
                      WHEN jsonb_typeof(m.payload) = 'object'
                      THEN CASE
                        WHEN jsonb_typeof(m.payload->'createdAt') = 'number'
                        THEN CASE
                          WHEN (m.payload->>'createdAt')::numeric > 0
                           AND (m.payload->>'createdAt')::numeric <= 9223372036854775000
                          THEN ROUND((m.payload->>'createdAt')::numeric)::bigint
                          ELSE NULL
                        END
                        ELSE NULL
                      END
                      ELSE NULL
                    END
                  ) > $2::bigint
              AND m.id NOT LIKE '%decision-answer%'
              AND COALESCE(m.payload->>'id', '') NOT LIKE '%decision-answer%'
              AND m.id NOT LIKE '%decision-follow-up%'
              AND COALESCE(m.payload->>'id', '') NOT LIKE '%decision-follow-up%'
          )
          OR EXISTS (
            SELECT 1
            FROM claude_messages r
            WHERE ${ QuestionChatSyncRepository.MOBILE_RELAY_HUMAN_TURN_PREDICATE }
          )
        )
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
        AND record->>'conversationId' = $2
        AND ${ QuestionChatSyncRepository.ELIGIBLE_PLAIN_QUESTION_PREDICATES }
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
      WHERE record->>'conversationId' = $1
        AND id <> $3
        AND (record->>'createdAt')::bigint < $2::bigint
        AND ${ QuestionChatSyncRepository.ELIGIBLE_PLAIN_QUESTION_PREDICATES }
      ORDER BY (record->>'createdAt')::bigint ASC, id ASC
    `, [conversationId, Math.trunc(beforeCreatedAt), excludeId]);
    return rows.map(row => row.record);
  }
}
