// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { DecisionRecord } from '@pkg/shared/decisions';

export interface DecisionQueryClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Persists decision answers and their durable chat transcript/mailbox effects through one query client. */
export class DecisionAnswerRepository {
  constructor(private readonly client: DecisionQueryClient) {}

  /** The answer, exact-thread transcript entry, and durable inbox message commit together. */
  async queueLateAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string, options: { retainOnly?: boolean } = {}): Promise<DecisionRecord | undefined> {
    const messageId = `decision-answer:${ record.id }`;
    const transcriptMessageId = `user_${ messageId }`;
    const transcriptRowId = `${ record.conversationId }:${ transcriptMessageId }`;
    const attempt = randomUUID();
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const humanAnswer = actor.kind === 'human';
    const delivery = humanAnswer && options.retainOnly ? 'unavailable' : 'queued';
    const decisionDelivery = delivery === 'unavailable' ? 'retained' : 'queued';
    const history = [{
      threadId: actor.kind === 'agent' ? actor.threadId : record.route?.chain.at(-1)?.threadId ?? record.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human',
      action: 'answered', at: Date.now(),
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}),
    }];
    const expectedHolder = actor.kind === 'agent' ? record.route?.holderIndex ?? null : null;
    const humanExpectedHolder = actor.kind === 'human' && record.route?.authority === 'any' && record.route.chain[record.route.holderIndex]?.kind === 'agent'
      ? record.route.holderIndex : null;
    const humanExpectedThread = humanExpectedHolder === null ? '' : record.route?.chain[humanExpectedHolder]?.threadId ?? '';
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH eligible_origin AS MATERIALIZED (
      SELECT origin.id,origin.agent_id
      FROM conversation_history origin
      WHERE origin.type IN ('chat','graph') AND (origin.id=$2 OR origin.thread_id=$2) AND origin.deleted_at IS NULL
        AND (NOT COALESCE(origin.hidden,FALSE) OR (
          origin.hidden=TRUE AND origin.source='thread-placeholder' AND origin.id=$2 AND origin.thread_id=$2
          AND $10::text='human' AND $14::text='unavailable'
          AND EXISTS (SELECT 1 FROM human_decisions custody
            WHERE custody.id=$1 AND custody.record->>'conversationId'=$2
              AND NULLIF(custody.record#>>'{payload,askerJobId}','') IS NOT NULL
              AND custody.record#>>'{payload,askerTaskIndex}' ~ '^[0-9]+$'
              AND (custody.record#>>'{requestedBy,jobId}' IS NULL OR custody.record#>>'{requestedBy,jobId}'=custody.record#>>'{payload,askerJobId}')
              AND (custody.record#>>'{requestedBy,taskIndex}' IS NULL OR custody.record#>>'{requestedBy,taskIndex}'=custody.record#>>'{payload,askerTaskIndex}'))
        ))
      ORDER BY (NOT COALESCE(origin.hidden,FALSE)) DESC,(origin.source IS DISTINCT FROM 'thread-placeholder') DESC,
        origin.last_active_at DESC NULLS LAST
      LIMIT 1
    ), chosen AS (
      UPDATE human_decisions SET status='answered',record=record || jsonb_build_object('status','answered','attention','answered','answerDelivery',$14::text,'answers',$3::jsonb,'answerAttempt',$7::text,'answeredBy',$8::jsonb) ||
        CASE WHEN record ? 'route' THEN jsonb_build_object('route', CASE WHEN status='answered' THEN record->'route' ELSE
          COALESCE(record->'route','{}'::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $12::jsonb) END) ELSE '{}'::jsonb END, updated_at=NOW()
      WHERE id=$1 AND record->>'kind'='question' AND record->>'conversationId'=$2
        AND ($10::text<>'human' OR EXISTS (SELECT 1 FROM eligible_origin))
        AND (status='expired' OR (status IN ('pending','deferred') AND ($10::text='human' OR record#>>'{payload,answerRoute}'='inbox'))
          OR (status='answered' AND record->>'answerDelivery' IS NULL AND record->'answeredBy'=$8::jsonb AND record->'answers'=$3::jsonb)
          -- One human retry of an answered row whose delivery was recovered as interrupted; this update moves
          -- attention to answered and delivery to queued, so a concurrent second retry no longer matches.
          OR (status='answered' AND record->>'answerDelivery'='interrupted' AND record->>'attention'='active' AND $8::jsonb->>'kind'='human'))
        AND (status='answered' OR COALESCE(record->>'attention','') NOT IN ('answered','dismissed'))
        AND ($8::jsonb->>'kind'='human' OR ($11::integer IS NOT NULL AND record#>>'{route,authority}'='any'
          AND (record#>>'{route,holderIndex}')::integer=$11 AND record#>>ARRAY['route','chain',$11::text,'threadId']=$13))
        AND ($17::integer IS NULL OR (record#>>'{route,authority}'='any'
          AND (record#>>'{route,holderIndex}')::integer=$17 AND record#>>ARRAY['route','chain',$17::text,'threadId']=$18))
        AND COALESCE(record#>>'{payload,lateAnswerDelivered}','false') <> 'true'
      RETURNING record
    ), queued AS (
      INSERT INTO agent_inbox_messages(message_id,receiver_channel,receiver_thread_id,sender,kind,body,ids,receiver_agent_id,delivered_at)
      SELECT $4,record->>'channel',$2,$9,$10,$5,$6::jsonb,
        CASE WHEN $10::text='human' THEN COALESCE(
          NULLIF((SELECT agent_id FROM eligible_origin),''),
          (SELECT receiver_origin.agent_id FROM conversation_history receiver_origin
            WHERE receiver_origin.type IN ('chat','graph') AND (receiver_origin.id=$2 OR receiver_origin.thread_id=$2)
              AND receiver_origin.deleted_at IS NULL AND NOT COALESCE(receiver_origin.hidden,FALSE)
              AND NULLIF(receiver_origin.agent_id,'') IS NOT NULL
            ORDER BY (receiver_origin.source IS DISTINCT FROM 'thread-placeholder') DESC,
              receiver_origin.last_active_at DESC NULLS LAST,receiver_origin.id DESC LIMIT 1))
          ELSE (SELECT agent_id FROM conversation_history WHERE (thread_id=$2 OR id=$2) AND deleted_at IS NULL AND NULLIF(agent_id,'') IS NOT NULL
            ORDER BY CASE WHEN thread_id=$2 THEN 0 ELSE 1 END,last_active_at DESC NULLS LAST,id DESC LIMIT 1) END,
        CASE WHEN $14='unavailable' THEN NOW() ELSE NULL END
      FROM chosen
      ON CONFLICT(message_id) DO UPDATE SET sender=EXCLUDED.sender,kind=EXCLUDED.kind,body=EXCLUDED.body,ids=EXCLUDED.ids,receiver_agent_id=EXCLUDED.receiver_agent_id,delivered_at=EXCLUDED.delivered_at,lease_owner=NULL,lease_expires_at=NULL RETURNING message_id
    ), transcript AS (
      INSERT INTO conversation_messages(id,conversation_id,role,content,kind,position,payload,created_at,updated_at)
      SELECT $15,origin.id,'user',$5,'user',
        COALESCE((SELECT MAX(position)+1 FROM conversation_messages WHERE conversation_id=origin.id),0),
        jsonb_build_object('id',$16::text,'kind','user','text',$5::text,'createdAt',(EXTRACT(EPOCH FROM NOW())*1000)::bigint),NOW(),NOW()
      FROM chosen
      JOIN eligible_origin origin ON TRUE
      WHERE $10='human'
      ON CONFLICT(id) DO NOTHING
      RETURNING id,conversation_id
    ), refreshed AS (
      UPDATE conversation_history h SET
        message_count=h.message_count + 1,
        last_message_preview=COALESCE(NULLIF(LEFT($5,200),''),h.last_message_preview),last_active_at=GREATEST(h.last_active_at,NOW())
      FROM transcript WHERE h.id=transcript.conversation_id RETURNING h.id
    ) SELECT chosen.record FROM chosen
      CROSS JOIN (SELECT count(*) FROM queued) queuedReceipt
      LEFT JOIN (SELECT count(*) FROM transcript) transcriptReceipt ON TRUE
      LEFT JOIN (SELECT count(*) FROM refreshed) headerReceipt ON TRUE`, [record.id, record.conversationId, JSON.stringify(answers), messageId, body, JSON.stringify({ messageId, threadId: record.conversationId, answerAttempt: attempt, decisionDelivery }), attempt, JSON.stringify(actor), humanAnswer ? 'you' : 'system:decision', humanAnswer ? 'human' : 'decision', expectedHolder, JSON.stringify(history), actor.kind === 'agent' ? actor.threadId : '', delivery, transcriptRowId, transcriptMessageId, humanExpectedHolder, humanExpectedThread]);
    return rows[0]?.record;
  }

  async markQuestionAnswerUnavailable(id: string, attempt?: string, conversationId?: string): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`WITH unavailable AS (
      UPDATE agent_inbox_messages SET delivered_at=COALESCE(delivered_at,NOW()),ids=jsonb_set(ids,'{decisionDelivery}','"retained"'),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id='decision-answer:' || $1 AND kind='human' AND delivered_at IS NULL
        AND COALESCE(ids->>'decisionDelivery','queued')='queued'
        AND ($2::text IS NULL OR ids->>'answerAttempt'=$2)
        AND ($3::text IS NULL OR receiver_thread_id=$3) RETURNING message_id
    ) UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"unavailable"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued'
        AND ('decision-answer:' || id) IN (SELECT message_id FROM unavailable) RETURNING id`, [id, attempt ?? null, conversationId ?? null]);
    return rows.length > 0;
  }

  async markQuestionAnswerDelivered(id: string): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`WITH delivered AS (
      UPDATE agent_inbox_messages SET delivered_at=COALESCE(delivered_at,NOW()),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id='decision-answer:' || $1 AND kind IN ('human','decision') RETURNING message_id
    ) UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"delivered"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued' RETURNING id`, [id]);
    return rows.length > 0;
  }

  /** A job answer is saved before the mailbox is touched, so a stopped asker never loses the decision. */
  async recordJobAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[]): Promise<DecisionRecord | undefined> {
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const history = [{ threadId: actor.kind === 'agent' ? actor.threadId : record.route?.chain.at(-1)?.threadId ?? record.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human', action: 'answered', at: Date.now(),
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}) }];
    const expectedHolder = actor.kind === 'agent' ? record.route?.holderIndex ?? null : null;
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET status='answered',
      record=record || jsonb_build_object('status','answered','attention','answered','answerDelivery','queued','answers',$2::jsonb,'answeredBy',$3::jsonb) ||
        CASE WHEN record ? 'route' AND status <> 'answered' THEN jsonb_build_object('route',
          COALESCE(record->'route','{}'::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $6::jsonb)) ELSE '{}'::jsonb END,updated_at=NOW()
      WHERE id=$1 AND record->>'kind'='question' AND record->>'conversationId'=$4
        AND (status='expired' OR (status IN ('pending','deferred') AND record#>>'{payload,answerRoute}'='inbox')
          OR (status='answered' AND record->>'answerDelivery' IS NULL AND record->'answeredBy'=$3::jsonb AND record->'answers'=$2::jsonb))
        AND (status='answered' OR COALESCE(record->>'attention','') NOT IN ('answered','dismissed'))
        AND ($3::jsonb->>'kind'='human' OR ($5::integer IS NOT NULL AND record#>>'{route,authority}'='any'
          AND (record#>>'{route,holderIndex}')::integer=$5 AND record#>>ARRAY['route','chain',$5::text,'threadId']=$7)) RETURNING record`,
    [record.id, JSON.stringify(answers), JSON.stringify(actor), record.conversationId, expectedHolder, JSON.stringify(history), actor.kind === 'agent' ? actor.threadId : '']);
    return rows[0]?.record;
  }

  async markJobAnswerUnavailable(id: string): Promise<void> {
    await this.client.query(`UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"unavailable"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued'`, [id]);
  }

  async markJobAnswerDelivered(id: string): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"delivered"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued' RETURNING id`, [id]);
    return rows.length > 0;
  }


}
