// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { DecisionAnswerItem, DecisionRecord } from '@pkg/shared/decisions';
import { appendDecisionAnswerWith, type Queryable } from '../database/models/ConversationThreadStore';

export interface DecisionTransactionClient {
  transaction?<T>(callback: (tx: Queryable) => Promise<T>): Promise<T>;
}

export class LateDecisionAnswerRepository {
  constructor(
    private readonly client: DecisionTransactionClient,
    private readonly appendTranscript = appendDecisionAnswerWith,
  ) {}

  /** Settle the answer, append its display notice and queue its mail in the same transaction. */
  async queueLateAnswer(record: DecisionRecord, answers: DecisionAnswerItem[], body: string): Promise<DecisionRecord | undefined> {
    if (!this.client.transaction) throw new Error('Late decision answers require a database transaction');
    const messageId = `decision-answer:${ record.id }`;
    const attempt = randomUUID();
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const humanAnswer = actor.kind === 'human';
    const history = [{
      threadId: actor.kind === 'agent' ? actor.threadId : record.route?.chain.at(-1)?.threadId ?? record.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human',
      action: 'answered', at: Date.now(),
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}),
    }];
    const expectedHolder = actor.kind === 'agent' ? record.route?.holderIndex ?? null : null;
    return this.client.transaction(async(tx) => {
      // Receipt/recovery locks inbox before decision. On a first answer the
      // mailbox is absent; the decision CAS then serializes concurrent submissions.
      const { rows: [previous] } = await tx.query(`SELECT receiver_channel, receiver_thread_id, receiver_agent_id, kind, delivered_at, ids->>'answerAttempt' AS attempt
        FROM agent_inbox_messages WHERE message_id=$1 FOR UPDATE`, [messageId]);
      const { rows: [chosen] } = await tx.query(`
        UPDATE human_decisions SET record=record || jsonb_build_object('attention','answered','answerDelivery','queued','answers',$3::jsonb,'answeredBy',$4::jsonb) ||
          CASE WHEN $8::bigint IS NOT NULL THEN jsonb_build_object('settledAt',$8::bigint) ELSE '{}'::jsonb END ||
          CASE WHEN record ? 'route' THEN jsonb_build_object('route', CASE WHEN status='answered' OR record->>'answerDelivery'='interrupted' THEN record->'route' ELSE
            COALESCE(record->'route','{}'::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $6::jsonb) END) ELSE '{}'::jsonb END, updated_at=NOW()
        WHERE id=$1 AND record->>'kind'='question' AND record->>'conversationId'=$2 AND record->>'channel'=$10
          -- A retry only owns the attempt it observed; missing legacy attempts match only missing attempts.
          AND (record->>'answerAttempt') IS NOT DISTINCT FROM $9::text
          AND (
            -- Interrupted retries replay the exact saved settlement, even if delivery left its status open.
            (record->>'answerDelivery'='interrupted' AND record->>'attention'='active'
              AND record->'answeredBy'=$4::jsonb AND record->'answers'=$3::jsonb
              AND (record->>'settledAt')::bigint IS NOT DISTINCT FROM $8::bigint)
            OR ((record->>'answerDelivery' IS DISTINCT FROM 'interrupted'
                OR COALESCE(record->'answers','[]'::jsonb) IN ('[]'::jsonb,'null'::jsonb))
              AND (status='expired' OR (status IN ('pending','deferred') AND record#>>'{payload,answerRoute}'='inbox')
                OR (status='answered' AND record ? 'route' AND record->>'answerDelivery' IS NULL AND record->'answeredBy'=$4::jsonb AND record->'answers'=$3::jsonb)
                OR (status='answered' AND record->>'answerDelivery'='interrupted' AND record->>'attention'='active' AND $4::jsonb->>'kind'='human'))))
          AND (status='answered' OR COALESCE(record->>'attention','') NOT IN ('answered','dismissed'))
          AND ($4::jsonb->>'kind'='human' OR ($5::integer IS NOT NULL AND record#>>'{route,authority}'='any'
            AND (record#>>'{route,holderIndex}')::integer=$5 AND record#>>ARRAY['route','chain',$5::text,'threadId']=$7))
          AND COALESCE(record#>>'{payload,lateAnswerDelivered}','false') <> 'true'
        RETURNING record
      `, [record.id, record.conversationId, JSON.stringify(answers), JSON.stringify(actor), expectedHolder,
        JSON.stringify(history), actor.kind === 'agent' ? actor.threadId : '', record.settledAt ?? null, record.answerAttempt ?? null, record.channel]);
      if (!chosen) return undefined;
      const settled: DecisionRecord = chosen.record;

      let receiver: string | undefined;
      const compatibleMail = !previous || (record.answerDelivery === 'interrupted' &&
        (!record.answerAttempt || previous.attempt === record.answerAttempt) && previous.receiver_channel === settled.channel &&
        previous.receiver_thread_id === settled.conversationId && previous.delivered_at &&
        previous.kind === (humanAnswer ? 'human' : 'decision'));
      const append = compatibleMail ? await this.appendTranscript(tx, settled.conversationId, {
        decisionId: settled.id,
        kind: 'notice',
        text: `Answer to "${ settled.title }": ${ answers.map(answer => `${ answer.question }: ${ answer.selected.join(', ') }`).join('; ') }`,
        createdAt: settled.settledAt ?? settled.route?.history?.findLast(event => event.action === 'answered')?.at ?? Date.now(),
      }, (agentId, channelId) => {
        if ((channelId && channelId !== settled.channel) ||
            (settled.requestedBy?.agentId && settled.requestedBy.agentId !== agentId) ||
            (previous && previous.receiver_agent_id !== agentId)) return false;
        receiver = agentId;
        return true;
      }) : 'unavailable';

      if (append === 'unavailable' || !receiver) {
        const { rows: [unavailable] } = await tx.query(`UPDATE human_decisions
          SET record=jsonb_set(record,'{answerDelivery}','"unavailable"'),updated_at=NOW()
          WHERE id=$1 RETURNING record`, [settled.id]);
        return unavailable.record;
      }

      const ids = JSON.stringify({ messageId, threadId: settled.conversationId, answerAttempt: attempt, decisionDelivery: 'queued' });
      // Retry the existing event, not a newly formatted envelope. The notice above
      // likewise keeps its original text, timestamp and position.
      const { rows: mail } = await tx.query(`INSERT INTO agent_inbox_messages
        (message_id,receiver_channel,receiver_thread_id,sender,kind,body,ids,receiver_agent_id)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
        ON CONFLICT(message_id) DO UPDATE SET
          ids=agent_inbox_messages.ids || jsonb_build_object('answerAttempt',EXCLUDED.ids->>'answerAttempt','decisionDelivery','queued'),
          delivered_at=NULL,lease_owner=NULL,lease_expires_at=NULL
        WHERE $9::boolean AND (agent_inbox_messages.ids->>'answerAttempt') IS NOT DISTINCT FROM $10::text
          AND agent_inbox_messages.receiver_channel=EXCLUDED.receiver_channel
          AND agent_inbox_messages.receiver_thread_id=EXCLUDED.receiver_thread_id
          AND agent_inbox_messages.receiver_agent_id=EXCLUDED.receiver_agent_id
          AND agent_inbox_messages.kind=EXCLUDED.kind AND agent_inbox_messages.delivered_at IS NOT NULL
        RETURNING message_id`, [messageId, settled.channel, settled.conversationId, humanAnswer ? 'you' : 'system:decision',
        humanAnswer ? 'human' : 'decision', body, ids, receiver, !!previous, previous?.attempt ?? null]);
      if (!mail.length) throw new Error('Conflicting decision answer inbox message');
      const { rows: [queued] } = await tx.query(`UPDATE human_decisions
        SET record=jsonb_set(record,'{answerAttempt}',to_jsonb($2::text)),updated_at=NOW()
        WHERE id=$1 RETURNING record`, [settled.id, attempt]);
      return queued.record;
    });
  }
}
